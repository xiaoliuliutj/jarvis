const statusEl = document.getElementById('status');
const detailEl = document.getElementById('detail');
const reconnectBtn = document.getElementById('reconnect');

const labels = {
  connected: '已连接',
  disconnected: '未连接',
  error: '连接出错',
  '': '未知',
};

function render(info) {
  const state = info && info.status ? info.status : 'disconnected';
  statusEl.textContent = labels[state] || state;
  statusEl.className = 'state ' + state;
  const parts = [];
  if (info && info.detail) parts.push(info.detail);
  if (info && info.connectedAt && state === 'connected') {
    const mins = Math.round((Date.now() - info.connectedAt) / 60000);
    parts.push(`已保持 ${mins} 分钟`);
  }
  detailEl.textContent = parts.join(' · ');
}

chrome.storage.local.get(['status', 'detail', 'connectedAt'], render);
chrome.storage.onChanged.addListener(changes => {
  chrome.storage.local.get(['status', 'detail', 'connectedAt'], render);
});

reconnectBtn.addEventListener('click', () => {
  chrome.runtime.reload();
});
