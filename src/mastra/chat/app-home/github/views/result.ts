import { CardText, Modal } from 'chat';
import type { DeviceLogin } from '../../../../types';
import { ids } from '../ids';

export const failedModal = (reason: string) => {
  const explained =
    {
      expired_token: 'The code ran out before GitHub confirmed.',
      interrupted: 'Gorkie restarted while waiting, losing track of this code.',
      unknown: 'Gorkie could not finish the sign-in.',
      unreachable: 'Gorkie could not reach GitHub.',
    }[reason] ?? `GitHub stopped the sign-in: ${reason}.`;
  // Chat SDK always draws a submit button. No handler takes this callback, so
  // Done just closes, instead of rerunning the sign-in check that sent it here.
  return Modal({
    callbackId: ids.failedModal,
    title: 'Not signed in',
    submitLabel: 'Done',
    closeLabel: 'Close',
    children: [
      CardText(`:warning: ${explained}`),
      CardText('Connect again from the Home tab for a new code.'),
    ],
  });
};

export const pendingModal = (device: DeviceLogin) =>
  Modal({
    callbackId: ids.modal,
    title: 'Not confirmed yet',
    submitLabel: 'Done',
    closeLabel: 'Close',
    children: [
      CardText(
        `GitHub has not confirmed yet. Open ${device.verificationUri} and enter this code. This updates once it does.`
      ),
      CardText(`\`${device.userCode}\``),
    ],
  });

export const connectedModal = (login: string) =>
  Modal({
    callbackId: ids.modal,
    title: 'Signed in',
    submitLabel: 'Done',
    closeLabel: 'Close',
    children: [
      CardText(`:white_check_mark: Signed in as *${login}*.`),
      CardText(
        'Gorkie now reaches the repositories you installed it on. The GitHub section shows that, and when it stops to ask.'
      ),
    ],
  });
