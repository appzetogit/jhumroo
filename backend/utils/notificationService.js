import Notification from '../models/Notification.model.js';
import User from '../models/User.model.js';
import Follow from '../models/Follow.model.js';
import { messaging } from '../config/firebase.js';
import { sendToUser } from '../config/socket.js';

const INVALID_TOKEN_CODES = ['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'];

/**
 * Send one FCM message to many tokens: chunks of 500 (FCM multicast limit), per-token fallback
 * when /batch 404s, and clears dead tokens from users. Returns number of successful deliveries.
 */
export const sendPush = async (message, tokens) => {
  if (!messaging || !tokens.length) return 0;
  let successCount = 0;
  const invalidTokens = [];

  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    try {
      const response = await messaging.sendEachForMulticast({ ...message, tokens: chunk });
      successCount += response.successCount;
      response.responses.forEach((resp, idx) => {
        if (!resp.success && INVALID_TOKEN_CODES.includes(resp.error?.code)) invalidTokens.push(chunk[idx]);
      });
    } catch (multicastErr) {
      const rawMsg = multicastErr?.message || '';
      if (!(rawMsg.includes('/batch') && (rawMsg.includes('404') || rawMsg.includes('Not Found')))) {
        console.error('FCM multicast error:', multicastErr);
        continue;
      }
      console.warn('FCM: Multicast 404 (/batch unsupported). Falling back to per-token send().');
      for (const token of chunk) {
        try {
          await messaging.send({ ...message, token });
          successCount++;
        } catch (err) {
          const code = err?.errorInfo?.code || err?.code;
          if (INVALID_TOKEN_CODES.includes(code)) invalidTokens.push(token);
        }
      }
    }
  }

  console.log(`FCM: ${successCount}/${tokens.length} delivered, ${invalidTokens.length} dead token(s) cleared.`);
  if (invalidTokens.length > 0) {
    await User.updateMany({ fcmToken: { $in: invalidTokens } }, { $set: { fcmToken: '' } });
    await User.updateMany({ fcmTokenMobile: { $in: invalidTokens } }, { $set: { fcmTokenMobile: '' } });
  }
  return successCount;
};

/**
 * Create an in-app notification and optionally send a push notification via FCM
 * @param {object} options
 * @param {string} options.recipient - Recipient user ID
 * @param {string} options.sender - Sender user ID  
 * @param {string} options.type - Notification type
 * @param {string} [options.reel] - Reel ID (optional)
 * @param {string} [options.comment] - Comment ID (optional)
 * @param {string} [options.liveStream] - Live stream ID (optional)
 * @param {string} [options.text] - Custom text (optional)
 * @param {boolean} [options.skipPush=false] - If true, skip FCM push (in-app only)
 */
export const createNotification = async ({ recipient, sender, type, liveStream, reel, comment, text, skipPush = false }) => {
  try {
    // Avoid self-notifications
    if (sender && recipient.toString() === sender.toString()) {
      return null;
    }

    // Automatically detect and upgrade follow to follow_back if recipient is already following sender
    if (type === 'follow') {
      try {
        const isFollowBack = await Follow.findOne({
          follower: recipient,
          following: sender,
          status: 'accepted'
        });
        if (isFollowBack) {
          type = 'follow_back';
        }
      } catch (err) {
        console.error('Error checking follow back status:', err);
      }
    }

    // Avoid duplicate notifications for follows, requests, likes, and mentions
    if (['follow', 'follow_request', 'follow_accept', 'follow_back', 'like', 'mention'].includes(type)) {
      const existing = await Notification.findOne({
        recipient,
        sender,
        type,
        ...(reel && { reel }),
        ...(comment && { comment })
      });

      if (existing) {
        existing.createdAt = new Date();
        existing.isRead = false;
        await existing.save();
        try {
          sendToUser(recipient.toString(), 'new_notification', existing);
        } catch (sErr) {}
        return existing;
      }
    }

    const notification = await Notification.create({
      recipient,
      sender,
      type,
      liveStream,
      reel,
      comment,
      text
    });

    try {
      sendToUser(recipient.toString(), 'new_notification', notification);
    } catch (socketErr) {}

    // Send push notification if messaging is initialized and not suppressed
    if (!skipPush && messaging) {
      try {
        // Fetch recipient's FCM tokens and notification preferences
        const user = await User.findById(recipient).select('fcmToken fcmTokenMobile username fullName notificationSettings');
        const senderUser = sender ? await User.findById(sender).select('username fullName') : null;
        
        if (user) {
          const settings = user.notificationSettings || {};
          let shouldSkip = false;
          if (type === 'like' && settings.likes === false) {
            shouldSkip = true;
          } else if (type === 'comment' && settings.comments === false) {
            shouldSkip = true;
          } else if (['follow', 'follow_back', 'follow_request', 'follow_accept'].includes(type) && settings.newFollowers === false) {
            shouldSkip = true;
          } else if (type === 'mention' && settings.mentionsAndTags === false) {
            shouldSkip = true;
          }

          if (shouldSkip) {
            console.log(`FCM: Skipping push notification of type ${type} for recipient ${recipient} due to user preferences.`);
            return notification;
          }
        }
        
        if (user && (user.fcmToken || user.fcmTokenMobile)) {
          // Deduplicate tokens — same token can be stored in both fields (e.g., single device)
          const rawTokens = [user.fcmToken, user.fcmTokenMobile].filter(t => t && t.trim() !== '');
          const tokens = [...new Set(rawTokens)];
          
          if (tokens.length > 0) {
            const senderName = senderUser?.fullName || senderUser?.username || 'Someone';
            let title = 'Jhumroo';
            let body = text || '';

            // Customize notification content based on type
            switch (type) {
              case 'live':
                title = `${senderName} is LIVE! 🔴`;
                body = text || `${senderName} started a live video. Watch it now!`;
                break;
              case 'report_status':
                title = 'Report Update';
                body = text || 'Your reported problem status has been updated';
                break;
              case 'like':
                title = 'New Like';
                body = `${senderName} liked your video`;
                break;
              case 'comment':
                title = 'New Comment';
                body = `${senderName} commented on your video`;
                break;
              case 'follow':
                title = 'New Follower';
                body = `${senderName} started following you`;
                break;
              case 'follow_back':
                title = 'New Follower';
                body = `${senderName} followed you back`;
                break;
              case 'follow_request':
                title = 'Follow Request';
                body = `${senderName} requested to follow you`;
                break;
              case 'follow_accept':
                title = 'Follow Request Accepted';
                body = `${senderName} accepted your follow request`;
                break;
              case 'message':
                title = 'New Message';
                body = `${senderName} sent you a message`;
                break;
              case 'mention':
                title = 'New Mention';
                body = `${senderName} mentioned you in a comment`;
                break;
            }

            // IMPORTANT: Send data-only message (no `notification` block).
            // If both `notification` AND `data` are present, Android/Chrome shows TWO notifications:
            //   1. One from FCM's automatic handling of `notification` block
            //   2. One from the service worker's onBackgroundMessage handler
            // By sending data-only, ONLY the service worker shows the notification (one notification).
            const message = {
              data: {
                type,
                title,
                body: body.length > 100 ? body.substring(0, 97) + '...' : body,
                senderId: sender ? sender.toString() : '',
                liveId: liveStream ? liveStream.toString() : '',
                reelId: reel ? reel.toString() : '',
                commentId: comment ? comment.toString() : '',
                click_action: 'FLUTTER_NOTIFICATION_CLICK',
              },
              // Data-only pushes default to normal priority: Android (Doze, vivo/oppo battery savers) delays
              // or drops them while the app is killed. High priority wakes the background handler now.
              android: { priority: 'high', ttl: type === 'live' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000 },
            };

            await sendPush(message, tokens);
          }
        }
      } catch (innerError) {
        console.error('Error in FCM sending process:', innerError);
      }
    }
    
    return notification;
  } catch (error) {
    console.error('Error creating notification:', error);
    return null;
  }
};

/**
 * Notify all followers when a user starts a live stream
 * Sends in-app notifications, FCM push notifications, and real-time socket events
 */
export const notifyFollowersLive = async ({ broadcasterId, liveStreamId, title }) => {
  try {
    const broadcaster = await User.findById(broadcasterId).select('username fullName profilePicture');
    if (!broadcaster) return;

    const broadcasterName = broadcaster.fullName || broadcaster.username || 'Someone';

    // Find all followers with accepted status
    const follows = await Follow.find({
      following: broadcasterId,
      status: 'accepted'
    }).select('follower');

    if (!follows || follows.length === 0) {
      console.log(`[LiveNotification] Broadcaster ${broadcasterId} has no followers to notify.`);
      return;
    }

    const followerIds = follows.map(f => f.follower.toString());
    console.log(`[LiveNotification] Notifying ${followerIds.length} followers of live stream ${liveStreamId}`);

    // Batches of 100 so a big creator going live doesn't fire thousands of DB/FCM calls at once.
    const text = `${broadcasterName} started a live video: "${title || 'Watch live now!'}"`;
    for (let i = 0; i < followerIds.length; i += 100) {
      await Promise.allSettled(followerIds.slice(i, i + 100).map(followerId =>
        createNotification({ recipient: followerId, sender: broadcasterId, type: 'live', liveStream: liveStreamId, text })
          .catch(err => console.error(`[LiveNotification] Error notifying follower ${followerId}:`, err))
      ));
    }
  } catch (error) {
    console.error('[LiveNotification] Error in notifyFollowersLive:', error);
  }
};

/**
 * Push for a direct message (push only: chats don't go into the Activity list). The app hides it while in the
 * foreground, where the socket already delivers it; muted conversations stay silent.
 */
export const sendMessagePush = async ({ receiver, sender, conversation, messageType, text }) => {
  try {
    if (conversation.mutedBy?.some((id) => id.toString() === receiver._id.toString())) return;
    const tokens = [...new Set([receiver.fcmToken, receiver.fcmTokenMobile].filter((t) => t && t.trim()))];
    if (!tokens.length) return;
    const preview = { image: '📷 Photo', video: '🎥 Video', reel: 'Shared a reel' }[messageType] || text || 'Sent you a message';
    await sendPush({
      data: {
        type: 'message',
        title: sender.fullName || sender.username || 'New message',
        body: preview.length > 100 ? preview.substring(0, 97) + '...' : preview,
        senderId: sender._id.toString(),
        senderUsername: sender.username || '',
        conversationId: conversation._id.toString(),
      },
      android: { priority: 'high', ttl: 24 * 60 * 60 * 1000 },
    }, tokens);
  } catch (error) {
    console.error('[MessagePush] failed:', error.message);
  }
};
