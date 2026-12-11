import { ChatUnreadTracker } from '../../src/lib/chat-unread';

test('realtime arrivals survive older snapshots and clearing one room keeps the others unread', () => {
  const tracker = new ChatUnreadTracker();
  const stale = tracker.beginSnapshot();
  tracker.receive('guide-group');
  expect(tracker.applySnapshot([], stale)).toBe(false);
  expect(tracker.hasUnread).toBe(true);

  tracker.applySnapshot([
    { id: 'guide-group', tripId: 'trip', unreadCount: 1 },
    { id: 'proposal', unreadCount: 1 },
  ], tracker.beginSnapshot());
  tracker.beginRead('room-trip');
  tracker.applySnapshot([
    { id: 'guide-group', unreadCount: 1 },
    { id: 'proposal', unreadCount: 1 },
  ], tracker.beginSnapshot());
  expect(tracker.hasUnread).toBe(true);
  tracker.beginRead('proposal');
  expect(tracker.hasUnread).toBe(false);
  tracker.finishRead('room-trip');
  tracker.finishRead('proposal');
  tracker.receive('guide-group');
  expect(tracker.hasUnread).toBe(true);
});

test('an account change invalidates an in-flight unread snapshot', () => {
  const tracker = new ChatUnreadTracker();
  const oldAccount = tracker.beginSnapshot();
  tracker.reset();
  expect(tracker.applySnapshot([{ id: 'previous-account-chat', unreadCount: 1 }], oldAccount)).toBe(false);
  expect(tracker.hasUnread).toBe(false);
});
