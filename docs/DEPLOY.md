# Go-live checklist — auto-content pipeline + sitemap

One-time steps to make everything in the auto-content system live in production.
Day-to-day operation and architecture are in
[auto-content-ops.md](./auto-content-ops.md).

Prereqs: `gcloud` authed to the **gptwiki** project with IAM admin; `gh` authed
to `oratis/GPTwiki`.

---

## 1. Deploy the app  ← makes the sitemap fix live

The repo has no auto-deploy. Production traffic is pinned to one named revision, so
a new revision, including one made by changing an environment variable, gets no
visitors until traffic is moved to it. `cloudbuild.yaml` does not move it, and
without `_GA_ID` it also builds an image with no analytics.

From a clean export of `main`, not a working folder:

```bash
SHA=$(git rev-parse --short=12 origin/main)
IMAGE=us-central1-docker.pkg.dev/gptwiki/gptwiki/gptwiki:release-$SHA
mkdir ../gptwiki-release && git archive "$SHA" | tar -x -C ../gptwiki-release && cd ../gptwiki-release

cat > release.yaml <<EOF
steps:
  - name: gcr.io/cloud-builders/docker
    args: ['build', '--build-arg', 'NEXT_PUBLIC_GA_ID=G-G6DSDW9X5D', '-t', '$IMAGE', '.']
images: ['$IMAGE']
timeout: 1200s
EOF
gcloud builds submit . --project=gptwiki --config=release.yaml

# A copy with no visitors, at its own URL. It keeps every setting of the live one.
gcloud run deploy gptwiki --project=gptwiki --region=us-central1 --image="$IMAGE" \
  --no-traffic --tag=candidate --revision-suffix="release-$SHA"
```

Check the candidate URL, then send visitors to it. To roll back, run the first
command again with the previous revision's name.

```bash
gcloud run services update-traffic gptwiki --project=gptwiki --region=us-central1 \
  --to-revisions="gptwiki-release-$SHA=100"
gcloud run services update-traffic gptwiki --project=gptwiki --region=us-central1 --remove-tags=candidate
```

Verify:
```bash
curl -sI https://gptwiki.net/api/sitemap                     # 200, fast (was 25s+ timeout)
curl -s "https://gptwiki.net/api/sitemap?page=editorial" | grep -c "<url>"   # ~1,685 original docs
```

To connect existing translations after deploying article-language canonicals, run
`FIREBASE_PROJECT_ID=gptwiki npx tsx scripts/backfill-editorial-topics.ts` with
Application Default Credentials. The dry run counts exact title/language matches
from checked-in editions. Review the count, then add `--apply` to fill missing
topic keys. Existing keys are preserved and concurrent edits fail the precondition;
rerun to resume. Allow the page cache to revalidate before checking hreflang.

## 2. Secrets & repo settings  (mostly done)

| Item | Status |
|---|---|
| Repo secret `ANTHROPIC_API_KEY` | ✅ set |
| Repo secret `ARK_API_KEY` (Seedream images) | ✅ set |
| Actions → General → "Allow GitHub Actions to create and approve pull requests" | ✅ enabled |

## Homepage editorial index

Deploy the `(editorialLocale, views DESC)` index in `firestore.indexes.json` and wait for Ready.
Only editorial documents receive `editorialLocale`; mirrors incur no entries for this index.
With Application Default Credentials, run `FIREBASE_PROJECT_ID=gptwiki npx tsx scripts/backfill-editorial-locale.ts`.
Repeat with `--apply` to populate eligible existing records before deploying the homepage.
Future editorial seeds carry the field automatically.

## 3. One-time WIF  ← activates auto-seed + sitemap-shards (keyless)

Run authed to **gptwiki** with IAM admin. Reuse the app's Firebase service
account (your deployed `FIREBASE_CLIENT_EMAIL`).

```bash
PROJECT=gptwiki
REPO=oratis/GPTwiki
POOL=github-pool
PROVIDER=github-provider
SA=<your-firebase-sa>@gptwiki.iam.gserviceaccount.com
PNUM=$(gcloud projects describe $PROJECT --format='value(projectNumber)')

gcloud projects add-iam-policy-binding $PROJECT \
  --member="serviceAccount:$SA" --role="roles/datastore.user"
gcloud storage buckets add-iam-policy-binding gs://gptwiki-images \
  --member="serviceAccount:$SA" --role="roles/storage.objectAdmin"

gcloud iam workload-identity-pools create $POOL --project=$PROJECT --location=global --display-name="GitHub Actions"
gcloud iam workload-identity-pools providers create-oidc $PROVIDER \
  --project=$PROJECT --location=global --workload-identity-pool=$POOL \
  --display-name="GitHub OIDC" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='$REPO'"

gcloud iam service-accounts add-iam-policy-binding $SA --project=$PROJECT \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$PNUM/locations/global/workloadIdentityPools/$POOL/attribute.repository/$REPO"

gh variable set GCP_WIF_PROVIDER --repo $REPO \
  --body "projects/$PNUM/locations/global/workloadIdentityPools/$POOL/providers/$PROVIDER"
gh variable set GCP_SEED_SA --repo $REPO --body "$SA"
```

Verify: `gh variable list --repo oratis/GPTwiki` shows `GCP_WIF_PROVIDER` + `GCP_SEED_SA`.

## 4. Confirm the loop

- **Publishing**: merge a daily content PR (from `auto-author`) → `auto-seed`
  auto-publishes en+zh+images and marks the backlog. Before WIF, publish with the
  local fallback: `npx tsx scripts/seed-editorial.ts --batch=auto-draft --apply`.
- **Backlog**: `suggest-topics` already tops it up daily — nothing to do.

## 5. (Optional) Full sitemap long-tail

Default sitemap = static + all original + last 60 days (fast, no scan). The
~19M mirror long-tail is **off by design and has never been enabled**: one run
reads every document (~19M reads, ~$11), and the index it publishes is itself a
read amplifier — 9,485 sub-pages x 2,000 docs, so a crawler working through the
whole thing costs another full corpus of reads. Arming it is a cost decision:

```bash
gh variable set SITEMAP_SHARDS_ENABLED --body true   # accept the cost; without it the job self-skips
gh workflow run sitemap-shards.yml                   # populates _meta/sitemap_shards
```

A dispatch with the variable unset fails loudly rather than skipping green.

The scan is paged into bounded 100k-doc queries and takes ~23 min on a GitHub
runner at the throughput measured before the fix. Do **not** respond to a
deadline error by raising `timeout-minutes` or by moving the job to a Cloud Run
Job — earlier advice here said exactly that, and it was wrong. The 600s budget
that killed the old unbounded scan is the Firestore SDK's own per-`.stream()`
retry timeout, so it travels with the code; lower `PAGE_SIZE` instead. See
`docs/auto-content-ops.md`.

---

## Search discovery pilot

After deployment, open `/sitemap.xml?page=pilot` and compare its canonical URLs with `src/lib/discovery-pilot.json`. Submit the root `/sitemap.xml` index in Search Console. Record the last read, discovered and indexed URLs, impressions and clicks for the pilot at launch and after 7 and 28 days. The former `/api/sitemap` entry point continues to work. Expand the legacy cohort by reviewing specific articles and their supporting sources.

## Steady state (after the above)

Your only recurring action is **merging the daily content PR** (the review gate).
Topics auto-fill, drafts auto-generate (en+zh+image), merge auto-publishes.

Workflows: `suggest-topics` (daily 03:07) · `auto-author` (daily 03:17) ·
`auto-seed` (on merge) · `sitemap-shards` (Sun 04:23).


## Hosted first-question trial

The Cloud Build deployment applies a daily allowance of two platform-funded chat or article generations per signed-in account, sharing a 50-generation UTC daily ceiling with the Arena. One successful question followed by publishing normally uses both personal units. Existing accounts with their own provider keys keep their existing access. These limits count generations; provider choice and token usage determine the actual bill. The app default outside this deployment remains BYOK.

For a rollout, keep the production GA measurement build argument and provider keys in place. Verify a fresh account can receive an answer, publish it, and see the quota message on the next attempt. Compare first answers, publications and seven-day returns against provider usage. Set `_FREE_DAILY_MESSAGES=0` in future builds to turn off the chat allowance. For an immediate rollback update `FREE_DAILY_MESSAGES=0` on the running service and keep the global Arena ceiling in place.

## PayPal donation checks

Set `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and `PAYPAL_ENVIRONMENT=live`
for the live merchant app. The legacy `NEXT_PUBLIC_PAYPAL_CLIENT_ID` name is
accepted at runtime, but the server-only name avoids build-time substitution.
For a sandbox deployment, explicitly use `PAYPAL_ENVIRONMENT=sandbox` and a
matching sandbox credential pair, even when running `next start`.
`GET /api/paypal/config` supplies the matching browser SDK URL and returns 503
when configuration is missing. It never returns the client secret or access token.

On 2026-11-14, the live credentials authenticated successfully, but the deployed
create-order endpoint returned HTTP 500. Cloud Run logs identified
`PAYEE_ACCOUNT_RESTRICTED`. This is a receiving-account restriction; changing
SDK versions or client secrets does not remove it. The merchant must resolve
the restriction with PayPal support, as described in the
[PayPal error guide](https://developer.paypal.com/api/errors/overview/).
The updated endpoint preserves the upstream error code and debug ID so the UI
can explain unavailability and support can trace the failed request.

PayPal reports this restriction only when someone tries to pay, so the page keeps
offering PayPal first. While the account stays restricted, clear
`PAYPAL_CLIENT_SECRET` on Cloud Run: visitors then see at once that PayPal is
unavailable, and start on USDC if that is switched on.

After the account is restored, set the secret again and verify creation, buyer
approval, capture, and the `donations/{orderId}` ledger in sandbox before a
merchant-approved live check.
A successful OAuth response alone does not prove that the merchant can receive
money. Captures use an order-specific idempotency key; pending or interrupted
confirmations retry the same order, including after a page reload. The ledger
stores the actual completed capture ID and amount. No real payment was captured
during the 2026-11-14 investigation.

## USDC donations on Base

Independent of the PayPal account above, and off until configured. Design and
reasoning: [web3-payments-plan.md](./web3-payments-plan.md).

**The same address is set in two places.** Cloud Run shows it to donors. GitHub
keeps its own copy, which `onchain-reconcile` uses for bookkeeping and compares
with the live site every hour.

Deploy the app before starting. Until then the site has no such endpoint, and the
address check fails instead of reporting "switched off".

1. Choose the wallet.
   - Use one whose recovery phrase you hold, **not an exchange deposit address**. An
     exchange credits only the networks it lists for that address, so USDC sent on
     Base can be lost.
   - Use it for nothing else. Every USDC transfer it receives on Base is recorded as
     a donation, including your own.
   - The address must start with `0x`. OKX may show an X Layer address as `XKO…`;
     replace `XKO` with `0x`.
   - Send 1 USDC on Base to it **and back out**. That is the only proof that the
     address is right and the key works.
2. Get an RPC URL. It must serve `eth_getLogs` over about 2,000 blocks and
   `eth_call` at least 24 hours back (longer after an outage). With a limit of 10
   blocks per query, which some free plans have, the job cannot finish.
   If the provider has a quota, use separate keys for Cloud Run and GitHub, so that
   traffic on the site cannot stop the bookkeeping.

   Two public endpoints work as a pair without a key, checked in December 2026 and
   with no guarantees: `https://base-rpc.publicnode.com` serves the logs but refuses
   to look up a transaction it does not have, and `https://mainnet.base.org` does the
   reverse. On GitHub put the first in `ONCHAIN_RPC_URL` and the second in
   `ONCHAIN_RPC_URL_FALLBACK`; on Cloud Run swap them.
3. Set the GitHub side and check it with a dry run. Do this just after minute 23 of
   the hour: from the next minute 23 on, the scheduled run writes. The dry run
   reports the address check as "switched off", which is correct at this point.

   ```bash
   gh secret set ONCHAIN_RPC_URL --repo oratis/GPTwiki
   gh secret set ONCHAIN_RPC_URL_FALLBACK --repo oratis/GPTwiki   # optional
   gh variable set ONCHAIN_DONATION_ADDRESS --repo oratis/GPTwiki --body "0x…"
   gh workflow run onchain-reconcile.yml --repo oratis/GPTwiki
   ```

4. Run it once more with `apply` ticked. This stores the starting balance and records
   the test transfer from step 1 as a donation. Set that row's `status` to `excluded`
   by hand. Do not delete it: anyone who submits its hash would bring it back.
5. Set `ONCHAIN_DONATION_ADDRESS` and `ONCHAIN_RPC_URL` on Cloud Run, then move
   traffic to the new revision as in section 1. No rebuild is needed. `ONCHAIN_BLOCKED_COUNTRIES` is best left
   unset; it contains commas, which `gcloud --update-env-vars` also uses to separate
   variables, and a list it cannot read hides the option everywhere.
6. Tell the hourly check that USDC is now supposed to be on. From then on it also
   fails when the option disappears.

   ```bash
   gh variable set ONCHAIN_SITE_LIVE --repo oratis/GPTwiki --body true
   ```

   Then check from an allowed country that the right address is shown, and from a
   blocked one that the option is absent. Cloudflare refuses the workflow's address
   check, so the check falls back to Cloud Run's own URL. If `ORIGIN_AUTH_SECRET` is
   ever set, that URL refuses it too, and the workflow needs the secret.
7. Open `/en/donate` with the browser console showing. There should be no
   Content-Security-Policy errors, and a PayPal payment should still go through.
   The policy also covers scripts that Cloudflare adds at the edge, which cannot
   be tested locally.

Never add a Cloudflare rule that caches `/donate` HTML. The page's security policy
carries a one-time value, and a cached copy would reuse it.

To switch it off, clear `ONCHAIN_DONATION_ADDRESS` **on Cloud Run only**, move traffic
to the new revision, and delete the GitHub variable `ONCHAIN_SITE_LIVE`. Leave the GitHub address set: a published
address can still receive money.

To change the wallet, change Cloud Run first. The address check fails until GitHub
matches, which is expected. Wait at least 30 minutes, let one more hourly run
finish its Reconcile step, and only then change the GitHub variable. The job follows
one address at a time, so check the old wallet yourself from then on.

When `onchain-reconcile` fails:

| Message | What to do |
|---|---|
| `THE SITE IS SHOWING A DIFFERENT DONATION ADDRESS` | Clear the address on Cloud Run at once, then find out who changed it |
| `should be offering USDC but says it is unavailable` | The address or RPC URL was cleared, or the blocked countries now include the US, where GitHub runs. Find out who changed it |
| `The site is taking donations on …` | Cloud Run has the wrong `ONCHAIN_NETWORK`. Clear the address there, then correct it |
| `Could not verify the address` | The site was down, or both Cloudflare and Cloud Run refused the check. Unverified, not safe |
| `RPC_UNAVAILABLE` | The provider refused calls for minutes. Finished ranges are saved and the next run continues. If it repeats, get an RPC URL with a key |
| `Balance mismatch` | The RPC dropped logs. The next run rescans; if it repeats, change provider |
| `needs compliance review` | The sender is on the OFAC list. Do not move or refund the funds; get legal advice |
| `is not in finalized blocks` | A donor was thanked for a payment that later disappeared. Check the hash on a block explorer |
