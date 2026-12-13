import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow } from 'electron';

const BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build');
const SIZE = 1024;

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: SIZE, height: SIZE, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } });
  const svg = readFileSync(path.join(BUILD, 'icon.svg'), 'utf8');
  const html = `<!DOCTYPE html><html><body style="margin:0;background:transparent">${svg}</body></html>`;
  await window.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = await window.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
  writeFileSync(path.join(BUILD, 'icon.png'), image.resize({ width: SIZE, height: SIZE }).toPNG());
  app.quit();
});
