/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Command } from '../commandManager';
import type { MarkdownPreviewManager } from '../preview/previewManager';

const markdownPreviewEditorViewType = 'vscode.markdown.preview.editor';
const markdownEditorViewType = 'vscode.markdown.editor';

interface ActiveMarkdownResource {
	readonly uri: vscode.Uri;
	readonly isCustomEditor: boolean;
}

/**
 * Resolves the resource of the active editor. Custom editors (such as the Markdown
 * preview and the hybrid Markdown editor) do not populate `window.activeTextEditor`,
 * so the active tab's `TabInputCustom` must be inspected as well.
 */
function getActiveMarkdownResource(previewManager: MarkdownPreviewManager): ActiveMarkdownResource | undefined {
	const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
	if (input instanceof vscode.TabInputCustom) {
		if (input.viewType !== markdownPreviewEditorViewType && input.viewType !== markdownEditorViewType) {
			return undefined;
		}
		return { uri: input.uri, isCustomEditor: true };
	}
	if (input instanceof vscode.TabInputText) {
		return { uri: input.uri, isCustomEditor: false };
	}
	if (previewManager.activePreviewResource) {
		return { uri: previewManager.activePreviewResource, isCustomEditor: false };
	}
	if (vscode.window.activeTextEditor) {
		return { uri: vscode.window.activeTextEditor.document.uri, isCustomEditor: false };
	}
	return undefined;
}

async function reopenEditorWith(viewType: string, resource: ActiveMarkdownResource): Promise<void> {
	// `reopenActiveEditorWith` targets the active tab, so no URI is passed: this matters
	// when the same resource is also open in another tab, where resolving it by URI
	// could replace the wrong editor.
	try {
		await vscode.commands.executeCommand('reopenActiveEditorWith', viewType);
	} catch {
		// Older or stripped down workbenches may not expose `reopenActiveEditorWith`.
		// Fall back to the default text editor rather than leaving the user stranded.
		try {
			await vscode.commands.executeCommand('reopenActiveEditorWith', 'default');
		} catch {
			await vscode.window.showTextDocument(resource.uri);
		}
	}
}

abstract class SwitchMarkdownEditorCommand implements Command {
	abstract readonly id: string;
	abstract readonly viewType: string;

	readonly #previewManager: MarkdownPreviewManager;

	public constructor(previewManager: MarkdownPreviewManager) {
		this.#previewManager = previewManager;
	}

	public async execute(): Promise<void> {
		const resource = getActiveMarkdownResource(this.#previewManager);
		if (resource) {
			await reopenEditorWith(this.viewType, resource);
		}
	}
}

export class EditNoteCommand extends SwitchMarkdownEditorCommand {
	public readonly id = 'markdown.editNote';
	public readonly viewType = markdownEditorViewType;
}

export class PreviewNoteCommand extends SwitchMarkdownEditorCommand {
	public readonly id = 'markdown.previewNote';
	public readonly viewType = markdownPreviewEditorViewType;
}
