import { useEffect, useState } from 'react';

/** Copies `text` and says so. A browser that refuses the clipboard gets told, so nobody believes a copy that never happened. */
export default function CopyButton({ text, label = 'Copy', className = '' }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!result) return undefined;
    const timer = setTimeout(() => setResult(null), 2_500);
    return () => clearTimeout(timer);
  }, [result]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setResult('Copied');
    } catch {
      setResult('Select the text and copy it');
    }
  };
  return (
    <button type="button" onClick={copy} className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${className}`}>
      <span aria-live="polite">{result || label}</span>
    </button>
  );
}
