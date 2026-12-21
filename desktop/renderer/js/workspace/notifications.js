import { button, h } from '../dom.js';
import { popover } from '../ui.js';
import { attempt, ws } from './api.js';
import { iconButton, stamp } from './widgets.js';

export function notificationMenu(app, anchor) {
  const { notifications } = app.store.data;
  popover(anchor, (node, close) => {
    node.classList.add('ws-notifications');
    node.append(
      h('div', { class: 'ws-inline ws-notifications-head' }, h('strong', { class: 'grow' }, 'Notifications'), button('Settings', { small: true, kind: 'ghost', onClick: () => {
        close();
        void app.openSettings('notifications');
      } }), notifications.length ? button('Clear', { small: true, kind: 'ghost', onClick: async () => {
        close();
        await attempt(() => ws('notifications.dismiss'));
      } }) : null),
      h('div', { class: 'popover-list' }, notifications.length ? notifications.map((entry) => {
        const item = h('div', { class: `ws-notification ${entry.readAt ? '' : 'unread'}` }, h('span', { class: `dot ${{ error: 'error', warning: 'warn', success: 'ok' }[entry.severity] ?? ''}` }), h('button', { type: 'button', class: 'link list-main', onClick: () => {
          close();
          void app.openNotification(entry);
        } }, h('strong', {}, entry.title), h('span', {}, entry.message), h('span', { class: 'ws-sub' }, stamp(entry.createdAt))), iconButton('close', 'Dismiss', async () => {
          item.remove();
          await attempt(() => ws('notifications.dismiss', { id: entry.id }));
        }, { kind: 'ghost' }));
        return item;
      }) : h('div', { class: 'ws-none' }, 'No notifications.')),
    );
  });
  if (notifications.some((entry) => !entry.readAt)) void ws('notifications.markRead').catch(() => {});
}
