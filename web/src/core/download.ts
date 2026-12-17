/** Browser download helper. Kept in `core/` so the chart layer does not import `ui/`. */
export function downloadBlob(filename: string, blob: Blob): number {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Give the browser a moment to start the download before revoking.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return blob.size;
}
