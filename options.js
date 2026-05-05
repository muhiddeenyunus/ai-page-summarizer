const apiKeyInput = document.getElementById("apiKey");
const saveBtn     = document.getElementById("saveBtn");
const clearBtn    = document.getElementById("clearBtn");
const toggleBtn   = document.getElementById("toggleBtn");
const statusMsg   = document.getElementById("statusMsg");
const keyDot      = document.getElementById("keyDot");
const keyStatus   = document.getElementById("keyStatus");

// On load — check if key already exists
window.onload = () => {
  chrome.storage.local.get(['apiKey', 'provider'], ({ apiKey, provider }) => {
    if (apiKey) {
      apiKeyInput.value = apiKey;
      setKeyIndicator(true, provider || 'gemini');
    } else {
      setKeyIndicator(false);
    }
  });
};

// Save key
saveBtn.addEventListener("click", () => {
  const key = apiKeyInput.value.trim();

  if (!key) {
    showStatus("⚠️ Please paste a valid API key first.", "orange");
    return;
  }

  // Save as 'apiKey' + set provider to gemini — matches what background.js reads
  chrome.storage.local.set({ apiKey: key, provider: 'gemini' }, () => {
    showStatus("✅ API key saved successfully!", "green");
    setKeyIndicator(true, 'gemini');
  });
});

// Clear key
clearBtn.addEventListener("click", () => {
  chrome.storage.local.remove(['apiKey', 'provider'], () => {
    apiKeyInput.value = "";
    showStatus("🗑️ API key removed.", "red");
    setKeyIndicator(false);
  });
});

// Show/hide key toggle
toggleBtn.addEventListener("click", () => {
  const isHidden = apiKeyInput.type === "password";
  apiKeyInput.type = isHidden ? "text" : "password";
  toggleBtn.textContent = isHidden ? "Hide" : "Show";
});

// Helpers
function showStatus(msg, color) {
  statusMsg.textContent = msg;
  statusMsg.style.color = color;
  setTimeout(() => (statusMsg.textContent = ""), 4000);
}

function setKeyIndicator(active, provider) {
  keyDot.className      = active ? "dot active" : "dot";
  keyStatus.textContent = active
    ? `API key saved — provider: ${provider}`
    : "No key saved";
}