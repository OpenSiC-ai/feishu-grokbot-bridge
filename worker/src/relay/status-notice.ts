/**
 * Fixed sentences the relay quotes back onto the inbound Feishu message.
 * Do not reword. They are a person who didn't answer in time, not a fault report.
 * No secrets, stacks, or ids.
 */
export const TIMEOUT_NOTICE_TEXT = "不好意思，我想了太久，这条还没来得及回你。";

/** Wake or dispatch never reached the bot. The sender needs to try once more. */
export const WAKE_NOTICE_TEXT = "这条我好像没接到，你再发一次就好。";

/**
 * How long a woken turn may stay unanswered before the timeout sentence.
 * The capability TTL stays longer (default 15 minutes), so a later feishu_send_reply
 * still goes out. This sentence does not use that one formal reply.
 */
export const SILENCE_NOTICE_MS = 5 * 60 * 1000;

/** A crashed claim can be taken again after one cron period. */
export const NOTICE_CLAIM_MS = 60_000;

export const STATUS_NOTICE_BATCH = 8;
