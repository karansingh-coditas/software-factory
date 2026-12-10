export function createNotifier() {
  const sent = [];
  return {
    sent,
    notify(event, payload) {
      sent.push({ event, payload });
    },
  };
}
