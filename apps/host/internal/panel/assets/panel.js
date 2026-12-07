const status = document.querySelector('#status');
const title = document.querySelector('#status-title');
const detail = document.querySelector('#status-detail');
const stopControl = document.querySelector('#stop-control');
const stopSharing = document.querySelector('#stop-sharing');
const launchKey = new URLSearchParams(location.hash.slice(1)).get('key');
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
let key = keyPattern.test(launchKey ?? '') ? launchKey : null;
try {
  if (key) sessionStorage.setItem('operator-key', key);
  else if (!launchKey) key = sessionStorage.getItem('operator-key');
} catch { /* Private browsing can disable storage; initial launch still works. */ }
if (location.hash) history.replaceState(null, '', location.pathname);

let socket;
let closing = false;

function update(text, description, { sharing = false, active = false } = {}) {
  title.textContent = text;
  detail.textContent = description;
  status.classList.toggle('active', active);
  stopControl.disabled = !active;
  stopSharing.disabled = !sharing;
}

function send(type) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ type }));
  return true;
}

if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) {
  update('无法连接本机 Host', '请由本机 Host 重新打开管理页。不要用房间邀请链接访问这里。');
} else {
  socket = new WebSocket(`ws://${location.host}/operator`);
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({ type: 'attach', key }));
  });
  socket.addEventListener('message', ({ data }) => {
    let state;
    try { state = JSON.parse(data); } catch { socket.close(); return; }
    if (typeof state?.sharing !== 'boolean') { socket.close(); return; }
    if (closing) return;
    if (typeof state.controller === 'string' && state.controller) {
      update('正在被远程控制', `当前控制者：${state.controller}`, { sharing: state.sharing, active: true });
    } else if (state.sharing) {
      update('正在共享主屏', '当前没有观众控制此电脑。', { sharing: true });
    } else {
      update('正在准备共享', 'Host 正在连接房间。');
    }
  });
  socket.addEventListener('close', () => {
    if (closing) update('共享连接已关闭', '可关闭此页。');
    else update('本机管理连接已断开', '如需确认共享已停止，请在启动 Host 的终端按 Ctrl+C。');
  });
  window.addEventListener('pagehide', () => socket.close());
}

stopControl.addEventListener('click', () => {
  if (send('stop-control')) {
    stopControl.disabled = true;
    detail.textContent = '正在撤销键鼠控制…';
  }
});
stopSharing.addEventListener('click', () => {
  if (send('stop-sharing')) {
    closing = true;
    update('正在停止共享', '当前控制也将结束。');
  }
});
