/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import markdownPackage from '../package.json' with { type: 'json' };
import markdownNls from '../package.nls.json' with { type: 'json' };

interface MenuItem {
	readonly command?: string;
	readonly when?: string;
	readonly group?: string;
}

const editNote = 'markdown.editNote';
const previewNote = 'markdown.previewNote';
const previewWhen = "activeCustomEditorId == 'vscode.markdown.preview.editor'";
const editorWhen = "activeCustomEditorId == 'vscode.markdown.editor'";

function menuItems(menuName: string): readonly MenuItem[] {
	return (markdownPackage.contributes.menus as Record<string, readonly MenuItem[]>)[menuName];
}

describe('Markdown note editor switching', () => {
	it('contributes edit and preview commands with localized titles', () => {
		for (const [commandId, titleKey] of [
			[editNote, 'markdown.editNote.title'],
			[previewNote, 'markdown.previewNote.title'],
		]) {
			const command = markdownPackage.contributes.commands.find(candidate => candidate.command === commandId);
			assert.ok(command, `${commandId} should be contributed`);
			assert.equal(command.title, `%${titleKey}%`);
			assert.ok((markdownNls as Record<string, string>)[titleKey], `${titleKey} should be localized`);
		}
	});

	it('shows a visible editor title action in the markdown preview and hybrid editors', () => {
		const titleItems = menuItems('editor/title');
		for (const [commandId, when] of [
			[editNote, previewWhen],
			[previewNote, editorWhen],
		]) {
			const item = titleItems.find(candidate => candidate.command === commandId);
			assert.ok(item, `${commandId} should be in editor/title`);
			assert.equal(item.group, 'navigation@4');
			assert.ok(item.when?.includes(when), `${commandId} should be scoped to the matching custom editor`);
		}
	});

	it('exposes both commands in the command palette for the matching custom editor', () => {
		const paletteItems = menuItems('commandPalette');
		for (const [commandId, when] of [
			[editNote, previewWhen],
			[previewNote, editorWhen],
		]) {
			const item = paletteItems.find(candidate => candidate.command === commandId);
			assert.ok(item, `${commandId} should be in commandPalette`);
			assert.equal(item.when, when);
		}
	});
});
