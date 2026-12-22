import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// serve-demo.mjs starts the HTTPS server at import time, so its settings injection is
// locked at the source level: the workbench configuration defaults are exactly where
// the save policy has to live, and the value must not drift back to the web default
// (`afterDelay` at 1000 ms), which wrote one server version per second of typing.
const source = await readFile(new URL('./serve-demo.mjs', import.meta.url), 'utf8');

function configurationDefaultsBlock() {
	const marker = 'configuration.configurationDefaults = {';
	const start = source.indexOf(marker);
	assert.ok(start >= 0, 'serve-demo.mjs must inject configurationDefaults into the workbench configuration');
	const end = source.indexOf('};', start);
	assert.ok(end > start, 'the configurationDefaults object literal must be closed');
	return source.slice(start, end);
}

test('the web workbench checkpoints autosave on focus change instead of every second', () => {
	const block = configurationDefaultsBlock();
	assert.match(block, /'files\.autoSave'\s*:\s*'onFocusChange'/, 'web default autosave must be onFocusChange');
	assert.doesNotMatch(block, /'files\.autoSave'\s*:\s*'afterDelay'/, 'web must not default to afterDelay');
});

test('the web save policy does not override the user-chosen autosave delay', () => {
	// onFocusChange is the product default; a user who explicitly picks afterDelay keeps
	// their own (default 1000 ms) delay, so the product must not silently inflate it.
	assert.doesNotMatch(configurationDefaultsBlock(), /'files\.autoSaveDelay'/);
});
