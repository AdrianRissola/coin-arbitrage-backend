const sendWsMessage = (connection, sendFunction, payload) => {
	const sendWsFunction = !sendFunction ? 'sendUTF' : sendFunction;
	const message = sendWsFunction === 'sendUTF' ? payload : Buffer.from(payload, 'utf8');
	connection[sendWsFunction](message);
};

const createOutbound = ({ policy, send, now = () => Date.now() }) => {
	const controls = [];
	const subscriptions = [];
	const perSecond = [];
	const perMinute = [];
	const perHour = [];
	const capacity = Math.max(1, policy.maxMessagesPerSecond);
	const secondLimit = Math.ceil(policy.maxMessagesPerSecond);
	const openedAt = now();
	let tokens = capacity;
	let updatedAt = openedAt;
	let timer = null;
	let closed = false;
	let hourLogged = false;

	const prune = (entries, time, duration) => {
		while (entries.length && entries[0] <= time - duration) entries.shift();
	};
	const drain = () => {
		if (timer) clearTimeout(timer);
		timer = null;
		if (closed) return;
		while (controls.length || subscriptions.length) {
			const time = now();
			tokens = Math.min(
				capacity,
				tokens + (Math.max(0, time - updatedAt) * policy.maxMessagesPerSecond) / 1000
			);
			updatedAt = time;
			prune(perSecond, time, 1000);
			prune(perMinute, time, 60000);
			prune(perHour, time, 3600000);
			const hourlyBlocked =
				policy.maxRequestsPerHour !== null && perHour.length >= policy.maxRequestsPerHour;
			if (!hourlyBlocked) hourLogged = false;
			const control = controls.length > 0;
			if (!control && hourlyBlocked && !hourLogged) {
				console.log('Subscription hourly budget exhausted; waiting');
				hourLogged = true;
			}
			let delay = Math.max(0, openedAt + policy.postConnectDelayMs - time);
			if (!control && tokens < 1)
				delay = Math.max(
					delay,
					Math.ceil(((1 - tokens) * 1000) / policy.maxMessagesPerSecond)
				);
			if (!control && perSecond.length >= secondLimit)
				delay = Math.max(delay, perSecond[perSecond.length - secondLimit] + 1000 - time);
			if (
				!control &&
				policy.maxMessagesPerMinute !== null &&
				perMinute.length >= policy.maxMessagesPerMinute
			)
				delay = Math.max(
					delay,
					perMinute[perMinute.length - policy.maxMessagesPerMinute] + 60000 - time
				);
			if (!control && hourlyBlocked)
				delay = Math.max(
					delay,
					perHour[perHour.length - policy.maxRequestsPerHour] + 3600000 - time
				);
			if (delay > 0) {
				timer = setTimeout(drain, delay);
				return;
			}
			const entry = control ? controls.shift() : subscriptions.shift();
			tokens -= 1;
			perSecond.push(time);
			perMinute.push(time);
			if (!control) perHour.push(time);
			try {
				send(entry.payload, entry.options);
			} catch (error) {
				console.log(`WebSocket send failed: ${error}`);
			}
		}
	};
	return {
		enqueue: (payload, options) => {
			if (closed) return;
			if (!['control', 'subscribe'].includes(options.kind))
				throw new Error('Invalid outbound message kind');
			(options.kind === 'control' ? controls : subscriptions).push({ payload, options });
			drain();
		},
		pending: () => controls.length + subscriptions.length,
		close: () => {
			closed = true;
			if (timer) clearTimeout(timer);
			timer = null;
			controls.length = 0;
			subscriptions.length = 0;
		},
	};
};

module.exports = { createOutbound, sendWsMessage };
