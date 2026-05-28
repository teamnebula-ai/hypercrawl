const ta = document.getElementById("allow");
const dot = document.getElementById("dot");
const state = document.getElementById("state");
const saveBtn = document.getElementById("save");

async function refresh() {
  const s = await chrome.storage.local.get(["allow", "connected"]);
  ta.value = (s.allow || []).join("\n");
  const connected = !!s.connected;
  dot.className = "dot " + (connected ? "on" : "off");
  state.textContent = connected ? "Connected to bridge" : "Disconnected";
}

saveBtn.addEventListener("click", async () => {
  const lines = ta.value.split("\n").map((s) => s.trim()).filter(Boolean);
  await chrome.storage.local.set({ allow: lines });
  saveBtn.textContent = "Saved";
  setTimeout(() => (saveBtn.textContent = "Save"), 1200);
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.connected || changes.allow) refresh();
});

refresh();
