import {label, panel} from '../ui/ui';
import {button} from '../ui/button';
import {messages} from '../messages/messages';
import {settingsLabelClass, settingsRowClass} from '../config/settingsStyles';
import {DropboxClient} from './dropbox';
import {connectDropbox, dropbox} from './dropboxdialog';

/**
 * The `Account` row of the Dropbox preferences pane ([U83], [R174]): the connection state and
 * `Connect Dropbox` (`#dropbox-connect`) or `Disconnect` (`#dropbox-disconnect`).
 */
export function dropboxAccountRow(client: DropboxClient = dropbox): HTMLElement {
  const state = label('dropbox-account-state', '');
  const connectBtn = button('dropbox-connect', 'Connect Dropbox', 'Sign in to Dropbox', () => void connect());
  const disconnectBtn = button('dropbox-disconnect', 'Disconnect', 'Forget the Dropbox sign-in', () => void disconnect());
  const sync = () => {
    const connected = client.connected();
    state.textContent = connected ? 'Connected' : 'Not connected';
    connectBtn.style.display = connected ? 'none' : '';
    disconnectBtn.style.display = connected ? '' : 'none';
  };
  const connect = async () => {
    await connectDropbox(client);
    sync();
  };
  const disconnect = async () => {
    try {
      await client.disconnect();
    } catch (e) {
      messages.error(`Cannot disconnect Dropbox: ${e instanceof Error ? e.message : String(e)}`);
    }
    sync();
  };
  sync();
  return panel('dropbox-account', settingsRowClass, [
    label('dropbox-account_label', 'Account', settingsLabelClass),
    panel('', undefined, [state, connectBtn, disconnectBtn]),
  ]);
}
