// Registers the Log4Stellar app-shell service worker for the workbench.
// This file is served before the session gate and injected into workbench HTML
// by the auth gateway. It registers a module worker with scope `/`.
(() => {
	if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) {
		return;
	}
	const register = () => {
		navigator.serviceWorker.register('/service-worker.js', { scope: '/', type: 'module' }).catch(() => {
			// Registration is an enhancement; never surface a failure to the workbench.
		});
	};
	if (document.readyState === 'complete') {
		register();
	} else {
		window.addEventListener('load', register, { once: true });
	}
})();
