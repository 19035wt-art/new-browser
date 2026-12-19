const form = document.getElementById("urlForm");
const urlInput = document.getElementById("urlInput");
const goButton = document.getElementById("goButton");
const downloadButton = document.getElementById("downloadButton");
const backButton = document.getElementById("backButton");
const forwardButton = document.getElementById("forwardButton");
const status = document.getElementById("status");
const viewer = document.getElementById("viewer");

let historyList = [];
let historyIndex = -1;
let expectedAddress = null;
let loadingTimer = null;

function updateButtons() {
  backButton.disabled = historyIndex <= 0;
  forwardButton.disabled =
    historyIndex >= historyList.length - 1;
}

function openPage(address, saveHistory = true) {
  if (address.startsWith("search:")) {
    searchPage(address.slice(7), saveHistory);
    return;
  }

  let url;
  let value = address.trim();

  try {
    if (!/^https?:\/\//i.test(value) && !/\s/.test(value)) {
      value = "https://" + value;
    }

    url = new URL(value);

    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error();
    }
  } catch {
    status.textContent = "URLを確認してください";
    return;
  }

  status.textContent = "読み込み中...";
  goButton.disabled = true;
  expectedAddress = url.href;
  clearTimeout(loadingTimer);
  loadingTimer = setTimeout(() => {
    if (status.textContent === "読み込み中...") {
      status.textContent = "接続がタイムアウトしました";
      goButton.disabled = false;
    }
  }, 20000);

  if (/\.(mp4|m4v|mov|webm|ogv|ogg|avi|mkv|mp3|m4a|aac|wav|flac|opus|jpg|jpeg|png|gif|webp|avif|bmp|svg|heic|heif|ico|tif|tiff)(?:[?#]|$)/i.test(url.href)) {
    viewer.src = "/media?url=" + encodeURIComponent(url.href);
  } else {
    viewer.src = "/view?url=" + encodeURIComponent(url.href);
  }
  urlInput.value = url.href;

  if (saveHistory) {
    historyList = historyList.slice(0, historyIndex + 1);
    historyList.push(url.href);
    historyIndex = historyList.length - 1;
  }

  updateButtons();
}

function searchPage(query, saveHistory = true) {
  const value = query.trim();

  if (!value) {
    status.textContent = "検索語を入力してください";
    return;
  }

  status.textContent = "検索中...";
  goButton.disabled = true;
  expectedAddress = "search:" + value;
  clearTimeout(loadingTimer);
  loadingTimer = setTimeout(() => {
    if (status.textContent === "検索中...") {
      status.textContent = "検索がタイムアウトしました";
      goButton.disabled = false;
    }
  }, 20000);

  viewer.src = "/search?q=" + encodeURIComponent(value);
  urlInput.value = value;

  if (saveHistory) {
    historyList = historyList.slice(0, historyIndex + 1);
    historyList.push("search:" + value);
    historyIndex = historyList.length - 1;
  }

  updateButtons();
}

viewer.addEventListener("load", () => {
  if (viewer.src && viewer.src !== "about:blank") {
    clearTimeout(loadingTimer);

    try {
      const errorHeading = viewer.contentDocument
        ?.querySelector("h2");
      if (errorHeading?.textContent.includes("ページを開けませんでした")) {
        const errorDetail = viewer.contentDocument.querySelector("p")?.textContent;
        status.textContent = errorDetail
          ? `読み込み失敗: ${errorDetail}`
          : "ページを開けませんでした";
        goButton.disabled = false;
        return;
      }

      status.textContent = "読み込みが完了しました";
      goButton.disabled = false;

      const metaAddress = viewer.contentDocument
        ?.querySelector('meta[name="viewer-address"]')
        ?.getAttribute("content");
      const location = viewer.contentWindow.location;
      const params = new URL(location.href).searchParams;
      let address = metaAddress || null;

      if (!address && location.pathname === "/view") {
        const url = params.get("url");
        if (url) address = url;
      } else if (!address && location.pathname === "/media") {
        const url = params.get("url");
        if (url) address = url;
      } else if (!address && location.pathname === "/search") {
        const query = params.get("q");
        if (query) address = "search:" + query;
      }

      if (address && address !== expectedAddress) {
        historyList = historyList.slice(0, historyIndex + 1);
        historyList.push(address);
        historyIndex = historyList.length - 1;
        urlInput.value = address.startsWith("search:")
          ? address.slice(7)
          : address;
        updateButtons();
      }

      if (address) {
        expectedAddress = address;
      }
    } catch {
      // iframeの読み込み先が制限される場合は履歴同期をスキップ
    }
  }
});

form.addEventListener("submit", event => {
  event.preventDefault();
  const value = urlInput.value.trim();
  const isUrl =
    /^https?:\/\//i.test(value) ||
    /^(?:localhost(?::\d+)?|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?|(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$))/i.test(value);

  if (isUrl) {
    openPage(value);
  } else {
    searchPage(value);
  }
});

downloadButton.addEventListener("click", () => {
  const value = urlInput.value.trim();

  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);

    if (!["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(url.hostname.toLowerCase()) &&
        !url.hostname.toLowerCase().endsWith(".youtube.com")) {
      status.textContent = "YouTubeのURLを入力してください";
      return;
    }

    downloadButton.disabled = true;
    status.textContent = "動画の準備中...";
    window.location.href = "/download?url=" + encodeURIComponent(url.href);

    setTimeout(() => {
      downloadButton.disabled = false;
      status.textContent = "ダウンロードを開始しました";
    }, 1500);
  } catch {
    status.textContent = "YouTubeのURLを確認してください";
  }
});

backButton.addEventListener("click", () => {
  if (historyIndex > 0) {
    historyIndex--;
    openPage(historyList[historyIndex], false);
  }
});

forwardButton.addEventListener("click", () => {
  if (historyIndex < historyList.length - 1) {
    historyIndex++;
    openPage(historyList[historyIndex], false);
  }
});

document.addEventListener("keydown", event => {
  if (event.altKey && event.key === "ArrowLeft") {
    event.preventDefault();
    backButton.click();
  } else if (event.altKey && event.key === "ArrowRight") {
    event.preventDefault();
    forwardButton.click();
  }
});

updateButtons();