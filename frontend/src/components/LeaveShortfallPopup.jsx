// Popup for the leave-balance lock (see api/axios.js).
import { useEffect, useState } from 'react';
import Modal from './Modal.jsx';

const DETAIL = /balance: (.+) has (\d+(?:\.\d+)?) day\(s\) left and this needs (\d+(?:\.\d+)?)/;

export default function LeaveShortfallPopup() {
  const [messages, setMessages] = useState([]);
  useEffect(() => {
    const show = (event) => setMessages([...new Set(event.detail)]);
    window.addEventListener('leave:shortfall', show);
    return () => window.removeEventListener('leave:shortfall', show);
  }, []);
  const close = () => setMessages([]);

  return (
    <Modal open={messages.length > 0} title="Not enough leave balance" onClose={close}
      footer={<button type="button" className="btn-primary" onClick={close}>OK</button>}>
      <div className="space-y-4">
        {messages.map((message) => {
          const [, name, left, need] = message.match(DETAIL) || [];
          if (!name) return <p key={message} className="text-sm">{message}</p>;
          return (
            <dl key={message} className="space-y-1 text-sm">
              <div className="font-semibold">{name}</div>
              <div className="flex justify-between gap-3"><dt>Leave remaining</dt><dd className="tabular-nums">{left} day(s)</dd></div>
              <div className="flex justify-between gap-3"><dt>This change needs</dt><dd className="tabular-nums">{need} day(s)</dd></div>
            </dl>
          );
        })}
        <p className="text-xs text-slate-500">Nothing was changed for this. Use Unpaid instead.</p>
      </div>
    </Modal>
  );
}
