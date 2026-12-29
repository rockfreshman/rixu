'use strict';

/*
 * 日序启动器：
 * 1. 若本地服务还没运行，就在后台启动 server.js（零依赖，只监听 127.0.0.1:47821）
 * 2. 用 Edge / Chrome 的“应用窗口”模式打开日序，并给它一个独立的配置目录 .profile
 *    —— 这样它看起来、用起来都像一个桌面应用，数据也固定存在这个目录里。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HOST = '127.0.0.1';
const PORT = Number(process.env.RIXU_PORT || 47821);
const APP_URL = `http://${HOST}:${PORT}/`;

function ping(timeout) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => { if (!done) { done = true; resolve(val); } };
    let req;
    try {
      req = http.get(`${APP_URL}__ping`, { timeout: timeout || 800 }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; if (body.length > 200) req.destroy(); });
        res.on('end', () => finish(res.statusCode === 200 && body.includes('rixu-ok')));
        res.on('error', () => finish(false));
      });
    } catch (err) {
      finish(false);
      return;
    }
    req.on('error', () => finish(false));
    req.on('timeout', () => { req.destroy(); finish(false); });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const env = process.env;
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function openDefaultBrowser() {
  try {
    if (process.platform === 'win32') {
      const p = spawn('cmd.exe', ['/c', 'start', '', APP_URL], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => console.error(`请手动在浏览器中打开：${APP_URL}`));
      p.unref();
    } else {
      const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const p = spawn(cmd, [APP_URL], { detached: true, stdio: 'ignore' });
      p.on('error', () => console.error(`请手动在浏览器中打开：${APP_URL}`));
      p.unref();
    }
  } catch (err) {
    console.error(`请手动在浏览器中打开：${APP_URL}`);
  }
}

async function main() {
  if (!(await ping())) {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      cwd: __dirname,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    let up = false;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      if (await ping(300)) { up = true; break; }
    }
    if (!up) {
      console.error('无法启动日序的本地服务：端口 47821 可能被其他程序占用。');
      console.error('你仍然可以直接用浏览器打开 index.html 使用（数据保存在浏览器中）。');
      process.exitCode = 1;
      return;
    }
  }

  const browser = findBrowser();
  if (!browser) {
    openDefaultBrowser();
    return;
  }

  const profileDir = path.join(__dirname, '.profile');
  const args = [
    `--app=${APP_URL}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,880',
    '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2',
    '--disable-background-networking',
  ];
  try {
    const browserProc = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
    browserProc.on('error', () => openDefaultBrowser());
    browserProc.unref();
  } catch (err) {
    openDefaultBrowser();
  }
}

main().catch((err) => {
  console.error('启动日序失败：', err && err.message ? err.message : err);
  process.exitCode = 1;
});
