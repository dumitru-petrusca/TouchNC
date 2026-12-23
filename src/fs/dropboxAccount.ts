import {label, panel} from '../ui/ui';
import {button} from '../ui/button';
import {messages} from '../messages/messages';
import {btnPrimaryClass} from '../ui/commonStyles';
import {settingsInlineActionClass, settingsLabelClass, settingsRowClass} from '../config/settingsStyles';
import {DropboxClient} from './dropbox';
import {connectDropbox, dropbox} from './dropboxdialog';

/**
 * The `Account` row of the Dropbox preferences pane ([U83], [R174]): `Connect Dropbox`
 * (`#dropbox-connect`) when not connected, else `Disconnect` (`#dropbox-disconnect`).
 */
export function dropboxAccountRow(client: DropboxClient = dropbox): HTMLElement {
  const connectBtn = button('dropbox-connect', 'Connect Dropbox', 'Sign in to Dropbox', () => void connect(), '', settingsInlineActionClass.plus(btnPrimaryClass));
  const disconnectBtn = button('dropbox-disconnect', 'Disconnect', 'Forget the Dropbox sign-in', () => void disconnect(), '', settingsInlineActionClass);
  const sync = () => {
    const connected = client.connected();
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
    panel('', undefined, [connectBtn, disconnectBtn]),
  ]);
}
