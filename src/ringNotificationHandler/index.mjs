import "dotenv/config";
import { createHash, randomUUID } from 'node:crypto';
import { getFormattedDateTime } from '../helpers/dateHelper/index.mjs';
import { sendSlackNotificationWithVideo } from '../helpers/notificationHelper/index.mjs';
import { uploadFileToMegaWithAccount } from '../helpers/uploadHelper/index.mjs';
import { recordVideoFromCamera } from '../helpers/videoHelper/index.mjs';
import { formatMessage, removeSlackChannelPrefix } from '../helpers/messageHelper/index.mjs';
import { getAIPoweredVideoDescription } from '../helpers/aiHelper/index.mjs';
import { purgeLocalFiles } from '../helpers/fileHelper/index.mjs';
import { trackPendingUpload } from '../helpers/fileHelper/pendingUpload.mjs';
import { logger } from "../helpers/logHelper/index.mjs";
import { getMegaCredentials, getSlackSettings, storeVideoEvent } from '../helpers/dbHelper/index.mjs';
import { archiveOldEventsIfStorageFull } from '../helpers/uploadHelper/storageCleanup.mjs';
import { notifyPushSubscribers } from '../helpers/notificationHelper/push.mjs';
import { publishDoorbellPress } from '../helpers/mcpHelper/doorbellPresses.mjs';
import { isDoorbellNotification, ringNotificationEventKey } from '../helpers/ringHelper/notification.mjs';

const { env } = process;
const recordingDurationSec = 10;

export async function handleRingNotification(camera, notif, emails, ringAccountId, configuredMegaCredentials) {
    const recipients = Array.isArray(emails) ? emails : [emails];
    if (!recipients.length || recipients.some(email => typeof email !== 'string' || !email.trim())) {
        throw new TypeError('At least one Google account email is required to handle Ring notifications.');
    }
    const accountEmails = [...new Set(recipients.map(email => email.trim().toLowerCase()))];
    const accountEmail = accountEmails[0];
    const isDoorbellPress = isDoorbellNotification(notif);
    if (isDoorbellPress) {
        const dingId = notif.data?.event?.ding?.id;
        const callEvent = {
            description: notif.android_config.body,
            timestamp: new Date(),
            cameraName: camera.name,
            isDoorbellPress: true,
            ...(typeof dingId === 'string' || typeof dingId === 'number' ? { eventId: String(dingId) } : {})
        };
        void Promise.all(accountEmails.map(email => notifyPushSubscribers(callEvent, email)))
            .catch(error => logger.error('Could not send the doorbell call notification:', error));
        void Promise.all(accountEmails.map(email => publishDoorbellPress(callEvent, email)))
            .catch(error => logger.error('Could not notify MCP subscribers of the doorbell press:', error));
    }
    let megaCredentials = configuredMegaCredentials;
    if (!megaCredentials) {
        try {
            megaCredentials = await getMegaCredentials(accountEmail);
        } catch (error) {
            logger.error('Could not load the Ring owner’s MEGA storage settings:', error);
            throw error;
        }
    }
    let settings;
    try {
        settings = await getSlackSettings(accountEmail);
    } catch (error) {
        logger.error('Could not load the Ring owner’s Slack settings:', error);
    }
    const slackTargets = settings?.botToken && settings?.channelId ? [{ settings }] : [];
    const slackConfigured = slackTargets.length > 0;
    const accountTag = createHash('sha256').update(accountEmail).digest('hex').slice(0, 12);
    const cameraName = String(camera.name ?? 'camera').replace(/[\\/]/g, '_');
    const videoFileName = `${cameraName}-${accountTag}-${getFormattedDateTime()}-${randomUUID()}.mp4`;

    const releaseSlackFile = trackPendingUpload(`${env.APP_RECORDING_FOLDER}/${videoFileName}`);
    logger.info('Recording video...');
    try {
        await recordVideoFromCamera(camera, videoFileName, recordingDurationSec);
    } catch (error) {
        releaseSlackFile();
        throw error;
    }
    logger.info('Video recorded. Uploading');

    const megaUploadPromise = uploadFileToMegaWithAccount(videoFileName, megaCredentials);

    const eventPromise = env.APP_ENABLE_AI === 'true'
        ? getAIPoweredVideoDescription(videoFileName, camera.name)
            .catch((error) => {
                logger.error('Could not generate an AI description; using the Ring notification text:', error);
                return { description: notif.android_config.body, category: null };
            })
        : Promise.resolve({ description: notif.android_config.body, category: null });
    const normalizedEventPromise = eventPromise.then(({ description, category }) => {
        const withoutSlackPrefix = removeSlackChannelPrefix(description);
        if (typeof withoutSlackPrefix !== 'string' || typeof camera.name !== 'string' || !camera.name) {
            return { description: withoutSlackPrefix, category };
        }
        const prefix = `${camera.name}:`;
        const trimmed = withoutSlackPrefix.trimStart();
        const normalizedDescription = trimmed.startsWith(prefix)
            ? removeSlackChannelPrefix(trimmed.slice(prefix.length).trimStart())
            : withoutSlackPrefix;
        return { description: normalizedDescription, category };
    });
    const messagePromise = normalizedEventPromise.then(({ description }) => formatMessage(description));

    let eventSaved = false;
    const eventTask = megaUploadPromise
        .then(async ({ link: megaLink, account: megaAccount } = {}) => {
            const timestamp = new Date();
            logger.info('Video uploaded to Mega');
            if (typeof megaLink !== 'string' || !megaLink) {
                logger.error('Mega upload completed without a link; no upload event was saved.');
                return;
            }

            try {
                const { description, category } = await normalizedEventPromise;
                const dingId = notif.data?.event?.ding?.id;
                const ringEventId = typeof dingId === 'string' || typeof dingId === 'number' ? ringNotificationEventKey(notif, dingId) : undefined;
                const storageAccount = megaAccount ?? (Array.isArray(megaCredentials) ? megaCredentials[0] : megaCredentials);
                const savedEvent = await storeVideoEvent(description, megaLink, timestamp, videoFileName, camera.name, category, ringAccountId, ringEventId, storageAccount, ...(isDoorbellPress ? [true] : []));
                eventSaved = true;
                logger.info('Mega upload event saved to MongoDB');
                if (!isDoorbellPress) {
                    await Promise.all(accountEmails.map(email =>
                        notifyPushSubscribers({ description, megaLink, ...savedEvent, cameraName: camera.name, category }, email)));
                }
                void archiveOldEventsIfStorageFull(accountEmail, ringAccountId, megaCredentials)
                    .catch(error => logger.error('Could not archive old events to free MEGA storage:', error));
            } catch (error) {
                logger.error('Failed to save or notify the account Mega upload event:', error);
            }
        })
        .catch(error => logger.error('Failed to upload video to Mega:', error))
        .finally(() => {
            if (!slackConfigured && eventSaved) {
                releaseSlackFile();
                purgeLocalFiles();
            } else if (!slackConfigured) {
                logger.error('Keeping the recording because no Slack delivery or saved video event is available.');
            }
        });
    void eventTask.catch(() => logger.error('Failed to finish account notification processing.'));

    const message = await messagePromise;
    if (!slackConfigured) {
        logger.info('Slack is not configured for this account; keeping recording and continuing without Slack.');
        return message;
    }

    logger.info('Sending Slack notification with video...');
    const deliveries = await Promise.allSettled(slackTargets.map(({ settings }) =>
        sendSlackNotificationWithVideo(message, videoFileName, settings)));
    const failed = deliveries.find(result => result.status === 'rejected');
    if (failed) {
        logger.error('Failed to send video to at least one Slack account; keeping the recording for retry.', failed.reason);
        throw failed.reason;
    }

    releaseSlackFile();
    purgeLocalFiles();
    logger.info('Video attached to Slack');

    return message;
}