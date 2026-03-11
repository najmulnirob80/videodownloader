const analyzeForm = document.getElementById("analyzeForm");
const videoUrlInput = document.getElementById("videoUrl");
const analyzeBtn = document.getElementById("analyzeBtn");
const message = document.getElementById("message");

const resultCard = document.getElementById("resultCard");
const thumb = document.getElementById("thumb");
const titleEl = document.getElementById("title");
const metaEl = document.getElementById("meta");
const loadingRow = document.getElementById("loadingRow");
const downloadBtn = document.getElementById("downloadBtn");
const qualityButtons = Array.from(document.querySelectorAll(".quality-btn"));

let currentUrl = "";
let selectedQuality = null;
let pollTimer = null;

function setMessage(text, type = "") {
  message.textContent = text || "";
  message.className = `message ${type}`.trim();
}

function secondsToClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const parts = [mins, secs].map((n) => String(n).padStart(2, "0"));
  if (hrs > 0) parts.unshift(String(hrs));
  return parts.join(":");
}

function stopPolling() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function setPreparing(isPreparing) {
  if (isPreparing) {
    loadingRow.classList.remove("hidden");
    downloadBtn.classList.add("hidden");
  } else {
    loadingRow.classList.add("hidden");
  }
}

function renderInfo(data) {
  resultCard.classList.remove("hidden");
  titleEl.textContent = data.title || "Video";

  const parts = [data.platform?.toUpperCase(), data.uploader, secondsToClock(data.duration)].filter(Boolean);
  metaEl.textContent = parts.join(" • ") || "Ready";

  if (data.thumbnail) {
    thumb.src = data.thumbnail;
    thumb.classList.remove("hidden");
  } else {
    thumb.src = "";
    thumb.classList.add("hidden");
  }

  qualityButtons.forEach((btn) => {
    const q = Number(btn.dataset.quality);
    const enabled = Boolean(data.qualities && data.qualities[q]);
    btn.disabled = !enabled;
    btn.classList.remove("active");
  });

  const firstEnabled = qualityButtons.find((btn) => !btn.disabled);
  selectedQuality = firstEnabled ? Number(firstEnabled.dataset.quality) : null;
  if (firstEnabled) firstEnabled.classList.add("active");

  downloadBtn.classList.add("hidden");
  setPreparing(false);
}

function markActiveQuality(quality) {
  qualityButtons.forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.quality) === quality);
  });
}

async function pollStatus() {
  if (!currentUrl || !selectedQuality) return;

  try {
    const response = await fetch(
      `/api/status?url=${encodeURIComponent(currentUrl)}&quality=${selectedQuality}`
    );
    const data = await response.json();

    if (!response.ok || !data.ok) {
      throw new Error(data.error || "Unable to check status.");
    }

    if (data.status === "ready") {
      setPreparing(false);
      downloadBtn.href = `/api/download?url=${encodeURIComponent(currentUrl)}&quality=${selectedQuality}`;
      downloadBtn.classList.remove("hidden");
      if (data.resolution) {
        metaEl.textContent = `${metaEl.textContent} • ${data.resolution}`.replace(/^ • /, "");
      }
      setMessage("Your download is ready.", "ok");
      return;
    }

    if (data.status === "error") {
      throw new Error(data.error || "Failed to prepare download.");
    }

    setPreparing(true);
    setMessage("Preparing your video...", "");
    pollTimer = setTimeout(pollStatus, 1500);
  } catch (err) {
    setPreparing(false);
    setMessage(err.message || "Something went wrong.", "error");
  }
}

async function startPrepare() {
  if (!currentUrl || !selectedQuality) {
    setMessage("Select an available quality.", "error");
    return;
  }

  stopPolling();
  setPreparing(true);
  setMessage("Preparing your video...", "");
  downloadBtn.classList.add("hidden");

  try {
    const response = await fetch("/api/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: currentUrl, quality: selectedQuality }),
    });

    const data = await response.json();
    if (!response.ok || !data.ok) {
      throw new Error(data.error || "Failed to prepare this quality.");
    }

    if (data.status === "ready") {
      setPreparing(false);
      downloadBtn.href = `/api/download?url=${encodeURIComponent(currentUrl)}&quality=${selectedQuality}`;
      downloadBtn.classList.remove("hidden");
      if (data.resolution) {
        metaEl.textContent = `${metaEl.textContent} • ${data.resolution}`.replace(/^ • /, "");
      }
      setMessage("Your download is ready.", "ok");
      return;
    }

    pollTimer = setTimeout(pollStatus, 1000);
  } catch (err) {
    setPreparing(false);
    setMessage(err.message || "Something went wrong.", "error");
  }
}

qualityButtons.forEach((btn) => {
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    selectedQuality = Number(btn.dataset.quality);
    markActiveQuality(selectedQuality);
    await startPrepare();
  });
});

analyzeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = videoUrlInput.value.trim();
  if (!url) return;

  stopPolling();
  currentUrl = url;
  selectedQuality = null;

  analyzeBtn.disabled = true;
  setPreparing(false);
  downloadBtn.classList.add("hidden");
  setMessage("Analyzing link...", "");

  try {
    const response = await fetch("/api/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });

    const data = await response.json();
    if (!response.ok || !data.ok) {
      throw new Error(data.error || "Could not analyze this link.");
    }

    renderInfo(data);
    if (!selectedQuality) {
      setMessage("No matching quality found for this video.", "error");
      return;
    }

    setMessage("Select quality and your download will start preparing.", "ok");
  } catch (err) {
    resultCard.classList.add("hidden");
    setMessage(err.message || "Something went wrong.", "error");
  } finally {
    analyzeBtn.disabled = false;
  }
});
