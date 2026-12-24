import { encode } from 'uqr';

/** Drawn here rather than by an image service, which could swap the address. */
export default function QrCode({ value, label }: { value: string; label: string }) {
  const { data } = encode(value, { ecc: 'M', border: 4 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${data.length} ${data.length}`} shapeRendering="crispEdges" className="h-52 w-52 rounded-lg bg-white">
      <path d={path} fill="#000" />
    </svg>
  );
}
