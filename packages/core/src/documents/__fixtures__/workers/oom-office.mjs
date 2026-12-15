// Test double for the office parse worker: allocates until the heap cap stops it.
export function parseOffice() {
  const hoard = [];
  for (;;) hoard.push(new Array(1_000_000).fill(hoard.length));
}
