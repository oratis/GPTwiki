# Web3 / 加密货币支付接入方案

> 调研日期：2026-12-22 · 代码基线：`235d37d` · 状态：**阶段 1 代码已完成，默认关闭，未上线；阶段 2、3 未开始**
> 相关文档：PayPal 现状见 [DEPLOY.md](./DEPLOY.md#paypal-donation-checks) · 商业化决策见 [project-review-2026-06.md](./project-review-2026-06.md) 附录 2 · 打点约束见 [analytics-plan-2026-08-21.md](./analytics-plan-2026-08-21.md)
>
> 行号对应上述基线，会漂移，以符号名为准。合规部分是事实整理，不是法律或税务意见。

## 0. 结论

1. **先做捐赠页的 Base 链 USDC 直收。** 全站只有 `/donate` 真正收钱，而它依赖的 PayPal 账户在 2026-11-14 被查出受限（`PAYEE_ACCOUNT_RESTRICTED`）。USDC 直收不经过任何商户账户，不受平台审批或封禁影响。
2. **Pro / 付费额度先建额度账本，再选收款通道。** 收款主体在 Stripe 支持地区就用 Stripe（银行卡、稳定币、订阅一次接完），否则用 x402 卖预付额度包。
3. **x402 按次付费留给将来的付费 API。** 现在没有可以卖的 API，先做协议没有意义。
4. **只支持一条链一个币：Base + USDC。** Stripe、Coinbase、x402 都支持这个组合，后续换通道不用换资产。

动工前需要所有者先定 §8 的五件事，其中 **D1（收款主体在哪里）决定第 2 条走哪条路**。

---

## 1. 支付点盘点

全仓库检索 `paypal / donate / waitlist / quota / pro / billing` 后，与钱有关的位置如下：

| # | 位置 | 现状 | 代码 | 接入方式 | 阶段 |
|---|---|---|---|---|---|
| P1 | 捐赠页 `/donate` | **唯一真实收款点**，仅 PayPal | `src/app/[locale]/donate/page.tsx`、`src/app/api/paypal/*`、`src/lib/paypal/*` | USDC 直收 | 1 |
| P2 | Pro 等待名单（个人主页） | 只收集意向，不收钱 | `ProWaitlistCard.tsx`、`src/app/api/waitlist/route.ts` | 额度包 / 订阅 | 2 |
| P3 | AI 额度用尽：聊天、发布、更新、合并、追问 | 返回 `QUOTA_EXHAUSTED`，只提示「加 key 或明天再来」 | 五个路由都走 `resolveApiKeyForUser`（`src/lib/ai/resolve-key.ts`） | 消耗付费额度 | 2 |
| P4 | Arena 对战额度用尽 | 同上，独立计量，一场算 2 次生成 | `src/lib/arena/battle-keys.ts` | 消耗付费额度 | 2 |
| P5 | 对外 API 按量计费 | **不存在**，只在推广计划里提过 | — | x402 | 3 |

入口有两个：导航栏的捐赠链接（`Header.tsx:53`）和 sitemap。导航链接带 `hidden sm:block`，页脚也没有捐赠链接，所以**手机上没有任何入口能到捐赠页**。阶段 1 已在页脚补上链接。

平台自己的支出（模型 API、GCP）和给作者分成不在本方案内。后者要替用户收集钱包、对外付款，合规负担是另一个量级。

### 现有代码里会影响接入的六个事实

1. **PayPal 流程不能照搬。** PayPal 是服务端发起扣款，浏览器中途关闭也不会扣钱。链上转账由用户钱包直接发出，**钱到了服务端可能完全不知道**，所以必须有独立于浏览器的对账任务。
2. **捐赠台账是响应之后才写的**（`capture-order/route.ts` 的 `after()`），三次失败后只留一行日志。链上确认必须先落库再返回成功。
3. **Cloud Run 最少实例数为 0**（`cloudbuild.yaml`），进程内的链上监听会随实例一起消失。定时任务应沿用仓库已有的 GitHub Actions + WIF 模式（见 `arena-snapshots.yml`）。
4. **`resolveApiKeyForUser` 在免费层关闭时提前返回 `needsConfig`**（`resolve-key.ts:44`）。付费额度的判断要放在这一行之前，否则付费用户会被要求自己配 key。
5. **聊天路径没有退款。** Arena 有 `refundArenaBattleQuota`，聊天生成失败时免费额度直接损失。免费时可以接受，收了钱就不行。
6. **`src/lib/crypto.ts` 已经是 AES 加密模块。** 新代码放 `src/lib/onchain/`，避免 `@/lib/crypto` 产生歧义。

---

## 2. 方案对比

资料可信度：✅ 读到官方原文 · ⚠️ 仅二手来源或官方自相矛盾 · ❓ 没查到

| 方案 | 费用 | 谁能用 | 资金形态 | 适合 | 裁决 |
|---|---|---|---|---|---|
| **USDC 直收（Base）** | 平台 0，付款人自付 gas | 不需要商户账户 | 自持 USDC | 捐赠 | ✅ **阶段 1** |
| **Stripe 稳定币** | 1.5% ✅ | 美国（纽约州除外）；欧盟、香港、墨西哥、瑞士为内测 ✅ | 结算成本地法币 ✅ | 订阅、额度包 | ✅ **阶段 2 首选**，取决于 D1 |
| **x402 + Coinbase CDP 代结算** | 每月前 1,000 笔链上结算免费，之后 $0.001/笔 ✅ | 需要 CDP 账号；地区限制 ❓ | 自持 USDC | API 按次付费、额度包 | ✅ 阶段 3；阶段 2 备选 |
| PayPal Pay with Crypto | 官方两处不一致：费率页称 2026-08-01 起 1.5%，营销页称 0.99% 到 2027-07-31 ⚠️ | 美国商户 ⚠️ | 美元 ✅ | — | ❌ 用的是同一个受限账户，解决不了问题 |
| Coinbase Business | 创建时才显示费率 ✅；迁移商户 1% ⚠️ | 仅美国、新加坡主体 ⚠️ | 进 Coinbase 账户 | 已有该账户时 | ❌ 相对 Stripe 没有额外收益。旧版 Coinbase Commerce 已于 2026-03-31 停用 ⚠️ |
| NOWPayments | 官网 1% ✅，第三方文章多写 0.5% ⚠️ | 限制地区 ❓ | 托管 / 非托管说法冲突 ⚠️ | 需要几百种币时 | ❌ 关键条款核实不了 |
| BTCPay Server | 0 ✅ | 自托管 | 自持 BTC | 比特币、闪电网络 | ⏸ 要多养一台服务器（官方两页分别写 2 GB/80 GB 和 4 GB/50 GB），且项目明确只专注比特币 ✅ |

### 为什么是 Base + USDC

- 三条候选通道都支持它，资产和地址不会因为换通道作废。
- USDC 与美元 1:1，现有的 $1–$10,000 金额规则（`src/lib/paypal/amount.ts`）可以直接沿用，不需要汇率。
- Stripe 单笔上限也是 $10,000 ✅，与现有上限一致。
- USDT、以太坊主网、Solana 等有用户明确要求再加。每加一条链，发错链的客诉和对账任务都会多一份。

---

## 3. 阶段 1：捐赠页 USDC 直收

### 3.1 用户流程

1. `/donate` 顶部增加付款方式切换：PayPal / USDC。**两者独立加载**，PayPal 不可用时默认选中 USDC（现在 PayPal 一失败整页就不可用）。
2. 选 USDC 后显示：网络（Base）、币种（USDC）、收款地址、复制按钮、二维码，以及一句「只接受 Base 网络上的 USDC，转错网络可能无法找回」。
3. 用户用任意钱包或交易所转账。**不需要连接钱包**，因此不引入钱包 SDK。
4. 可选：粘贴交易哈希，页面确认到账并致谢。用户不粘贴也没关系，对账任务会补记。

二维码有两种，可切换。**默认是纯地址**，所有钱包都能读；另一种用 EIP-681（状态 Final ✅）带上网络和金额，金额单位是 10⁻⁶ USDC：

```
ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=<收款地址>&uint256=10000000
```

各钱包对带 `@8453` 的支持程度没有验证过，所以带金额的不作默认。上线前用目标钱包逐个扫码，确认可靠后再考虑改默认。钱包若误把合约地址当成收款人，USDC 合约会拒绝这笔转账（已查：该合约把自身列入黑名单），不会丢币。

### 3.2 服务端

| 接口 / 任务 | 作用 |
|---|---|
| `GET /api/onchain/config` | 返回网络、合约、收款地址。未配置或地区受限时返回 503，与 `/api/paypal/config` 行为一致，`no-store` |
| `POST /api/onchain/confirm` | 入参只有 `txHash`。查交易收据、解析、落库后返回。交易未上链返回 202，前端稍后重试。交易哈希是公开的，这个接口不能用来发放任何有价值的东西 |
| `scripts/reconcile-onchain-donations.ts` + 每小时 workflow | 按区块游标扫描转入记录，补记漏单，并把 `included` 升级为 `finalized` |

RPC 用原生 `fetch` 调 JSON-RPC 即可，与 `src/lib/paypal/server.ts` 的写法一致，**阶段 1 不需要新增 viem 等依赖**。CI 会对生产依赖跑 `npm audit --audit-level=high`，少一棵依赖树就少一类构建失败。

核心校验逻辑如下，完整实现在 `src/lib/onchain/transfers.ts`（另外排除了零金额转账和被重组的日志）。已用 Base 主网 12 笔真实转账验证，失败交易、假币合约、他人收款三种情况都会被拒绝：

```ts
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export function creditsTo(receipt: Receipt, token: string, recipient: string) {
  if (receipt.status !== '0x1') return [];
  const to = '0x' + recipient.slice(2).toLowerCase().padStart(64, '0');
  return receipt.logs
    .filter((l) => l.address.toLowerCase() === token.toLowerCase() &&
      l.topics.length === 3 && l.topics[0] === TRANSFER && l.topics[2].toLowerCase() === to)
    .map((l) => ({
      id: `eip155-8453_${receipt.transactionHash}_${Number(l.logIndex)}`,
      from: '0x' + l.topics[1].slice(26),
      atomic: BigInt(l.data).toString(),
    }));
}
```

必须遵守的规则：

- **只看日志，不看 `tx.to`。** 实测 12 笔 USDC 转账中有 7 笔的 `tx.to` 不是 USDC 合约（智能钱包、聚合器、批量转账）。按 `tx.to` 判断会漏掉一半以上。
- **必须核对合约地址。** 任何人都能部署一个也叫 USDC 的合约并发出同样的事件。
- **金额全程用整数字符串**，不经过浮点数。
- **唯一键是「链 + 交易哈希 + logIndex」。** 一笔交易可能包含多次转入，只用哈希会漏记。

### 3.3 台账

沿用 `donations` 集合，新增字段，旧文档没有 `provider` 时视为 `paypal`：

```ts
// donations/eip155-8453_{txHash}_{logIndex}
{
  provider: 'usdc-base',
  txHash: string, logIndex: number, blockNumber: number,
  from: string,              // 仅后台可见，用于合规核查
  amountAtomic: string,      // "10000000"
  amount: string, currency: 'USDC',
  status: 'included' | 'finalized',
  createdAt: number, finalizedAt?: number,
  blockTime?: number,        // 链上时间，定稿时写入，用于税务计价
  sanctioned?: boolean,      // 定稿时写入，见 §6
}
```

用 `create()` 写入，遇到 `ALREADY_EXISTS`（code 6）视为成功，与现有 PayPal 台账的幂等方式相同。

**不把付款地址关联到登录用户。** 链上记录永久公开，一旦关联，等于公开该用户的全部资产往来。

### 3.4 确认与对账

官方给出的 Base 确认阶段 ✅：约 200 ms 进入区块；约 2 分钟打包到以太坊，此后从未发生过重组；约 20 分钟最终确定（实测 `finalized` 落后 1,240 秒）。

- 致谢页面：进入区块即可显示。捐赠没有交付物，重组的损失只是一条台账。
- 台账定稿：以 `finalized` 为准。

对账任务的设计依据是实测，而不是节点文档：

| 实测现象（2026-12-22） | 设计要求 |
|---|---|
| Base 出块约 0.2 秒，**一小时约 18,000 个区块** | 必须分页，不能一次查完 |
| 官方公共 RPC 对 `eth_getLogs` 一直返回 `request limit reached`；其文档也写明不适合生产 ✅ | 用付费或带 key 的 RPC，并配一个备用 |
| 不同节点单次查询上限差别很大：有的 50 或 100 个区块，有的 2,000 个以上 | 页大小可配置，报错时减半重试 |
| 某节点查询约 1 秒前的区块时返回 0 条且不报错（原因未确认）；查 2 分钟前的区块时，4 个节点结果一致 | **只扫到 `finalized`**，不追最新区块 |

游标存 `meta/onchainCursor_{chainId}_{地址}`，换钱包会自动重新开始。每 50,000 个区块为一段，用 `balanceOf` 核对：**余额变化应等于转入减转出**，不相等就报错，且游标不前移，下次重扫这一段。这样即使节点静默漏返回也能发现。因此 RPC 必须能查约 20 分钟前的历史余额。

首次运行默认回看 24 小时。如果那之前钱包已有余额，会给出警告而不是静默忽略。已确认的记录若在定稿区块里找不到，只报警，不自动修改。

### 3.5 配置

```bash
# 均为运行时变量，无默认值；未设收款地址 = 功能关闭
ONCHAIN_NETWORK=base                # 或 base-sepolia
ONCHAIN_DONATION_ADDRESS=
ONCHAIN_RPC_URL=
ONCHAIN_RPC_URL_FALLBACK=
ONCHAIN_BLOCKED_COUNTRIES=          # ISO 国家码，逗号分隔；留空 = 默认名单 CN,CU,IR,KP；none = 不限制
```

收款地址**不能写死在仓库里**：这是 MIT 开源项目，写死会让所有 fork 的捐赠流向本站。`platform-owner.ts` 对同类问题已经采用「无默认值」的做法。

| 网络 | Chain ID | USDC 合约（Circle 官方 ✅） |
|---|---|---|
| Base | 8453 | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Base Sepolia（测试） | 84532 | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

### 3.6 改动清单

- 新增：`src/lib/onchain/`、`src/app/api/onchain/{config,confirm}/route.ts`、`scripts/reconcile-onchain-donations.ts`、`scripts/check-onchain-address.ts`、`scripts/test-onchain.ts`、`.github/workflows/onchain-reconcile.yml`、`src/components/donate/`、`src/components/layout/DonateLink.tsx`、`src/lib/donate-csp.ts`
- 修改：`donate/page.tsx`（拆成两个付款组件）、`src/proxy.ts`、`Header.tsx`、`Footer.tsx`、`translations.ts`、`.env.example`、`README.md`、`DEPLOY.md`、`main_intro.md`
- 翻译：新文案要补齐 15 种语言。现有的 `donate.unavailable` 等 key 只有中英文，其余 13 种语言会显示英文，可一并补上。
- 打点：`donation_completed` 增加 `provider`。**不发送地址和交易哈希**，与打点方案「不带 PayPal orderId / payer 信息」的约束一致。

---

## 4. 阶段 2：付费额度与 Pro

**启动条件：** 等待名单人数和 `question_denied`（原因为 `QUOTA_EXHAUSTED`）的数据能证明有人愿意付费。2026-06 的决策是「暂不收费」，本方案不替所有者推翻它。

### 4.1 先建账本，与收款方式无关

```ts
// creditAccounts/{userId}      余额，单位：一次生成（与 FREE_GLOBAL_DAILY_GENERATIONS 相同）
{ balance: number, updatedAt: number }

// creditLedger/{entryId}       只增不改；entryId 由来源决定，天然幂等
{ userId, delta, reason: 'purchase' | 'spend' | 'refund', paymentId?, createdAt }

// payments/{paymentId}         付款意图，在扣款之前写入
{ userId, provider: 'stripe' | 'x402', sku, amount, status, createdAt }
```

`resolveApiKeyForUser` 的判断顺序改为：自己的 key → 平台所有者 → 免费额度 → **付费额度** → 提示购买。实现时注意：

- 付费额度的检查要覆盖「免费层关闭」的分支（§1 事实 4）。
- 付费生成**不计入** `FREE_GLOBAL_DAILY_GENERATIONS`，否则免费用户用完全站上限后，付费用户也会被拒绝。
- 五个聊天类路由补上失败退款，做法参照 `refundArenaBattleQuota`。
- Arena 的 `resolveBattleKeys` 不走上面的函数，需要单独接入，一场扣 2。
- 额度只能在站内消费，**不能提现、转让或兑换**，避免变成对外发行的储值产品。

### 4.2 收款通道：由 D1 决定

**主体在 Stripe 支持地区 → Stripe。** 银行卡和稳定币共用 Checkout，稳定币部分结算成法币，不需要自己管理钱包。已核实的限制 ✅：

- 需在后台申请「Stablecoins and Crypto」并等待审核；纽约州企业不可用；稳定币订阅需要另外申请内测。
- 付款是异步的，以 webhook（`checkout.session.completed`、`invoice.paid`）为准，不能信任浏览器跳转。
- 支持全额和部分退款，退回原钱包；没有拒付。

**主体不在支持地区 → x402 预付额度包。** 用户在浏览器里签一次名授权，由代结算方上链，不需要持有 ETH。不做自动续费，用完再买。

**不要用「直接转账 + 提交交易哈希」来卖额度。** 链上哈希是公开的，任何人都能抢先提交别人的付款来领取额度。捐赠没有交付物所以没有这个问题，卖东西就有。x402 的付款是在用户已登录的请求里提交的，付款与账号天然绑定。

x402 流程中，服务端要先写入 `payments`（含付款人和授权 nonce）再结算。这样即使结算成功后进程崩溃，也能按 nonce 查链上状态补发额度。

---

## 5. 阶段 3：x402 付费 API

**启动条件：** 先有值得付费的接口。现有的搜索和文章接口是免费的，内容又以 CC BY-SA 的维基镜像为主，不适合收费。更合适的是「提问并返回带引用的答案」，成本和价值都清楚。

- 流程（官方仓库 ✅）：返回 402 和 `PAYMENT-REQUIRED` → 客户端带 `PAYMENT-SIGNATURE` 重试 → 校验 → 生成 → 结算 → 返回结果和 `PAYMENT-RESPONSE`。
- 计价：固定价用 `exact`，按 token 用量用 `upto`（授权上限，按实际结算）✅。
- 依赖：`@x402/next` 2.35.0 要求 `next >= 16.4.6`，仓库正好是 16.4.6；`@x402/evm` 会带入 viem，只能在服务端引用。
- 公共代结算服务 `x402.org` 只用于测试网 ✅，主网用 CDP。CDP 会做 OFAC 和风险地址筛查 ✅，服务端只需要收款地址和 CDP API key。
- **与 Cloudflare 冲突：** 迁移指南要求开启 Bot Fight Mode，而 x402 的客户端本来就是机器人。上线前必须验证 API 路径不会被质询。Stripe 的 webhook 同样要验证。

---

## 6. 合规

| 事项 | 已核实的事实 | 对本项目的含义 |
|---|---|---|
| **中国大陆** | 银发〔2026〕42号（2026-02-06 施行，同时废止 2021 年 237 号文）规定：「境外单位和个人不得以任何形式非法向境内主体提供虚拟货币相关服务」✅ | 本站有中文版。单纯接受捐赠是否属于「相关服务」需要律师判断；**在得到结论前，默认对大陆访客隐藏加密支付**。如果运营者本人在境内，风险更高，应先咨询再动工 |
| **美国制裁** | OFAC：虚拟货币交易的合规义务与法币相同 ✅ | 链上直收无法拒收。对账任务用 OFAC 官方 SDN 名单筛查付款地址（2026-12-18 版含 127 个 EVM 地址），命中后标记并报警。此时冻结不动并咨询律师，**不要自行退回**。筛查只认名单上的地址，不追踪资金来源 |
| **美国税务** | IRS：稳定币属于数字资产；作为付款收到时按当时的美元公允价值计收入 ✅ | 台账已含金额和时间。除非主体是合格慈善组织，页面**不能写「可抵税」** |
| **欧盟 MiCA** | 服务商过渡期最晚到 2026-07-01，已结束 ✅ | 只收款不代客兑换或托管，一般不是服务商，仍需确认 |
| **美国 GENIUS 法案** | 2025-07-18 签署，最迟 2027-01-18 生效 ✅ | 针对发行方和数字资产服务商；已读部分未见针对普通商户的条款（全文未逐字读完） |

**地区限制按 IP 国家判断，不按界面语言。** 使用 Cloudflare 的 `CF-IPCountry` 请求头；请求头缺失、国家未知（`XX`）或 Tor（`T1`）都按受限处理。国家码无法表示克里米亚等地区级制裁，需要时另加规则。中文用户不等于大陆用户，反过来也一样。

---

## 7. 安全

| 风险 | 对策 |
|---|---|
| **收款地址被替换**（最严重，且不可追回） | 服务器上不存私钥。定时任务从公网读取 `/api/onchain/config`，与 GitHub 仓库变量中的地址比对，不一致立即报警。改地址需两处同时修改 |
| 页面被注入脚本后改写地址 | `/donate` 有内容安全策略（`src/lib/donate-csp.ts`），未授权的脚本不执行。策略跟随整页加载，所以指向 `/donate` 的链接必须用 `DonateLink`。它拦不住只改文字的 HTML 注入，也不防 PayPal、Google、Cloudflare 自己的脚本出问题 |
| 地址配置写错 | 开启前先转 1 USDC 并完整转出一次，证明私钥可用 |
| 同一笔付款重复入账 | 唯一键 + `create()`（§3.2） |
| 虚假退款请求 | **不自动退回 `from` 地址**：从交易所转出时，`from` 是交易所的热钱包，退回去用户收不到。人工核实后处理 |
| 私钥丢失 | 硬件钱包，助记词离线备份。余额定期转出，不长期堆积 |

钱包建议用**硬件钱包的普通地址**，而不是多签合约。普通地址在所有 EVM 链上通用，用户发错链时还有机会找回；多签合约在其他链上不一定存在。金额变大后再迁移到多签。

---

## 8. 需要所有者决定

| # | 问题 | 建议 | 影响 |
|---|---|---|---|
| **D1** | 收款主体在哪个国家，个人还是公司？（迁移指南只写了「主体在海外」） | — | 决定阶段 2 用 Stripe 还是 x402，也决定税务处理 |
| **D2** | 对哪些地区隐藏加密支付？ | 先隐藏中国大陆和受制裁地区 | §6 |
| **D3** | 谁保管收款钱包？ | 所有者本人的硬件钱包 | 阶段 1 的前提 |
| **D4** | 收到的 USDC 持有还是换成法币？ | 定期兑换，减少记账工作 | 需要一个能用的交易所账户 |
| **D5** | Pro 什么数据达标才启动？ | 先查等待名单人数再定 | 阶段 2 是否开工 |

PayPal 仍要继续申诉。大多数捐赠者没有 USDC，加密支付是补充，不是替代。

---

## 9. 测试与上线

**自动化测试**（`scripts/test-onchain.ts`，CI 自动发现，不访问网络）：失败交易、假币合约、他人收款、同一交易多笔转入、重复提交、超大金额不丢精度、未上链返回 202、未配置返回 503、国家头缺失按受限处理、分页中途失败时游标不前移。

**上线顺序：**

1. Base Sepolia 完整走通：转账、粘贴哈希、关闭页面后由对账任务补记。
2. 主网设置地址，小额转入转出各一次。
3. 用准备支持的钱包逐个扫码，至少包含一个交易所 App。
4. 线上验证 Cloudflare 没有拦截新接口，且受限地区看不到入口。
5. 开放入口，观察一周对账任务。

**回滚：** 在 Cloud Run 上清空 `ONCHAIN_DONATION_ADDRESS`，并删除仓库变量 `ONCHAIN_SITE_LIVE`（它表示站点应当在收 USDC，留着会让每小时的检查报错）。接口返回 503，入口自动消失，不需要重新构建。**对账任务要继续运行**：已经公开过的地址之后仍可能收到钱，所以任务的地址应来自仓库变量，不依赖线上开关。

---

## 10. 尚未核实

- PayPal 账户当前状态：最近一次记录是 2026-11-14，本次没有复查。
- 稳定币订阅如何自动扣款：Stripe 文档只说客户授权后可继续扣款，没有说明机制。
- CDP 代结算和 Coinbase Business 的地区限制：官方页面没写或无法访问。
- NOWPayments 的限制地区与托管条款：条款页失效或无法解析。
- EIP-681 二维码在主流钱包中的兼容性：需要真机测试。

## 11. 来源

均于 2026-12-22 读取。

**官方：** Stripe [稳定币支付](https://docs.stripe.com/payments/stablecoin-payments)、[接入指南](https://docs.stripe.com/payments/accept-stablecoin-payments)、[订阅](https://docs.stripe.com/billing/subscriptions/stablecoins)、[价格](https://stripe.com/pricing) · x402 [CDP 网络与费用](https://docs.cdp.coinbase.com/x402/network-support)、[协议仓库](https://github.com/x402-foundation/x402)、[文档](https://docs.x402.org/) · Coinbase [Checkouts API](https://docs.cdp.coinbase.com/coinbase-business/checkout-apis/overview) · PayPal [费率](https://www.paypal.com/us/business/paypal-business-fees)、[加密支付](https://www.paypal.com/us/business/accept-crypto-payments) · Circle [USDC 合约地址](https://developers.circle.com/stablecoins/usdc-contract-addresses) · Base [交易最终性](https://docs.base.org/base-chain/network-information/transaction-finality)、[网络连接](https://docs.base.org/base-chain/quickstart/connecting-to-base) · [EIP-681](https://eips.ethereum.org/EIPS/eip-681)、[EIP-3009](https://eips.ethereum.org/EIPS/eip-3009) · BTCPay [常见问题](https://docs.btcpayserver.org/FAQ/General/)、[其他币种](https://docs.btcpayserver.org/FAQ/Altcoin/)、[部署要求](https://docs.btcpayserver.org/FAQ/Deployment/)、[服务器规格](https://docs.btcpayserver.org/Docker/specs/) · NOWPayments [价格](https://nowpayments.io/pricing)

**法规：** [银发〔2026〕42号](https://www.pbc.gov.cn/tiaofasi/144941/3581332/2026020619591971323/index.html) · [OFAC 虚拟货币问答](https://ofac.treasury.gov/faqs/topic/1626) · [IRS 数字资产](https://www.irs.gov/filing/digital-assets) · [ESMA MiCA](https://www.esma.europa.eu/esmas-activities/digital-finance-and-innovation/markets-crypto-assets-regulation-mica) · [GENIUS 法案全文](https://www.govinfo.gov/content/pkg/PLAW-119publ27/html/PLAW-119publ27.htm)

**二手（均为竞品撰写，仅用于 Coinbase Commerce 停用与地区限制）：** [CoinStack](https://dev.to/coinstack/coinbase-commerce-alternatives-after-the-shutdown-421l) · [Payzum](https://payzum.com/blog/coinbase-commerce-alternatives/)

**链上实测：** Base 主网公共节点只读查询，2026-12-22，样本为单个区块的全部转账和 12 笔逐笔解码，用于验证做法，不是统计结论。
