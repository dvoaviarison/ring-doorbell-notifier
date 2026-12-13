const doorbellNotificationCategory = 'com.ring.pn.live-event.ding';

export function isDoorbellNotification(notification) {
    return notification.android_config?.category === doorbellNotificationCategory;
}

export function ringNotificationEventKey(notification, id) {
    return isDoorbellNotification(notification) ? JSON.stringify(['doorbell-press', String(id)]) : String(id);
}
