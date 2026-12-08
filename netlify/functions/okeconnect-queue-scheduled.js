const { reapExpiredWithdrawals, triggerQueueWorker } = require('./okeconnect');

exports.handler = async () => {
  if (process.env.WITHDRAWAL_QUEUE_SCHEDULER_ENABLED !== 'true') {
    return json(200, { status: 'disabled' });
  }

  try {
    const reapedCount = await reapExpiredWithdrawals();
    console.info('[WITHDRAWAL QUEUE] Scheduled reaper completed:', {
      processed: reapedCount
    });
    await triggerQueueWorker();
    return json(200, { status: 'triggered', reaped: reapedCount });
  } catch (error) {
    console.error('[WITHDRAWAL QUEUE] Scheduled trigger failed:', error.message);
    throw error;
  }
};

function json(statusCode, data) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    },
    body: JSON.stringify(data)
  };
}
