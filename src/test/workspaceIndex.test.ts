import * as assert from 'assert';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { WorkspaceIndex } from '../workspaceIndex';

function updateFile(index: WorkspaceIndex, uri: vscode.Uri): Promise<void> {
	const update = Reflect.get(index, 'updateFile') as (uri: vscode.Uri) => Promise<void>;
	return Reflect.apply(update, index, [uri]);
}

function updateDocument(index: WorkspaceIndex, document: vscode.TextDocument): Promise<void> {
	const update = Reflect.get(index, 'updateDocument') as (document: vscode.TextDocument) => Promise<void>;
	return Reflect.apply(update, index, [document]);
}

suite('Prism workspace symbol index', () => {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..');

	test('resolves declarations at the requested line and respects parameter reassignments', async () => {
		const file = path.join(root, 'workspace-index-visible.rb');
		const source = [
			'value = 1',
			'current = value',
			'value = "text"',
			'later = value',
			'def run(argument)',
			'  before = argument',
			'  argument = 2',
			'  after = argument',
			'end'
		].join('\n');
		const uri = vscode.Uri.file(file);
		const index = new WorkspaceIndex(async () => Buffer.from(source));

		try {
			await updateFile(index, uri);
			assert.strictEqual(index.findSymbol(file, 2, 'value')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(file, 4, 'value')?.inferredType, 'String');
			assert.strictEqual(index.findSymbol(file, 6, 'argument')?.kind, 'param');
			assert.strictEqual(index.findSymbol(file, 8, 'argument')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 8, 'argument')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(file, 8, 'before')?.kind, 'lvar');
		} finally {
			index.dispose();
		}
	});

	test('keeps local and member lookup inside lexical ownership boundaries', async () => {
		const file = path.join(root, 'workspace-index-boundaries.rb');
		const source = [
			'outer = 1',
			'class A',
			'  @value = 1',
			'  def read',
			'    local = 2',
			'  end',
			'end',
			'class B',
			'  def read',
			'    @value',
			'    local',
			'  end',
			'end'
		].join('\n');
		const index = new WorkspaceIndex(async () => Buffer.from(source));

		try {
			await updateFile(index, vscode.Uri.file(file));
			assert.strictEqual(index.findSymbol(file, 5, '@value'), undefined);
			assert.strictEqual(index.findSymbol(file, 5, 'outer'), undefined);
			assert.strictEqual(index.findSymbol(file, 10, '@value'), undefined);
			assert.strictEqual(index.findSymbol(file, 11, 'local'), undefined);
		} finally {
			index.dispose();
		}
	});

	test('keeps class-object and instance-method variables separate', async () => {
		const file = path.join(root, 'workspace-index-instance-receiver.rb');
		const source = [
			'class Store',
			'  @class_value = 1',
			'  def self.class_read',
			'    @class_value',
			'  end',
			'  def first',
			'    @instance_value = "first"',
			'  end',
			'  def second',
			'    @instance_value',
			'    @class_value',
			'  end',
			'end'
		].join('\n');
		const index = new WorkspaceIndex(async () => Buffer.from(source));

		try {
			await updateFile(index, vscode.Uri.file(file));
			assert.strictEqual(index.findSymbol(file, 4, '@class_value')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(file, 10, '@instance_value')?.inferredType, 'String');
			assert.strictEqual(index.findSymbol(file, 11, '@class_value'), undefined);
		} finally {
			index.dispose();
		}
	});

	test('does not resolve same-named constants from unrelated namespaces', async () => {
		const first = path.join(root, 'workspace-index-a.rb');
		const second = path.join(root, 'workspace-index-b.rb');
		const contents = new Map([
			[first, [
				'module A',
				'  TOKEN = 1',
				'  class Record',
				'    VALUE = 2',
				'  end',
				'end'
			].join('\n')],
			[second, [
				'module B',
				'  def read',
				'    TOKEN',
				'    VALUE',
				'  end',
				'end'
			].join('\n')]
		]);
		const index = new WorkspaceIndex(async uri =>
			Buffer.from(contents.get(uri.fsPath) ?? '')
		);

		try {
			await updateFile(index, vscode.Uri.file(first));
			await updateFile(index, vscode.Uri.file(second));
			assert.strictEqual(index.findSymbol(second, 3, 'TOKEN'), undefined);
			assert.strictEqual(index.findSymbol(second, 4, 'VALUE'), undefined);
		} finally {
			index.dispose();
		}
	});

	test('resolves reopened compatible owners across files', async () => {
		const first = path.join(root, 'workspace-index-owner-a.rb');
		const second = path.join(root, 'workspace-index-owner-b.rb');
		const index = new WorkspaceIndex(async uri => Buffer.from(
			uri.fsPath === first
				? 'module Shared\n  TOKEN = 1\nend'
				: 'module Shared\n  def read\n    TOKEN\n  end\nend'
		));

		try {
			await updateFile(index, vscode.Uri.file(first));
			await updateFile(index, vscode.Uri.file(second));
			assert.strictEqual(index.findSymbol(second, 3, 'TOKEN')?.kind, 'constant');
		} finally {
			index.dispose();
		}
	});

	test('prefers matching namespaces across files over current-file globals', async () => {
		const first = path.join(root, 'workspace-index-global.rb');
		const second = path.join(root, 'workspace-index-shared.rb');
		const contents = new Map([
			[first, [
				'TOKEN = 1',
				'module Shared',
				'  def read',
				'    TOKEN',
				'  end',
				'end'
			].join('\n')],
			[second, [
				'module Shared',
				'  TOKEN = "namespaced"',
				'end'
			].join('\n')]
		]);
		const index = new WorkspaceIndex(async uri =>
			Buffer.from(contents.get(uri.fsPath) ?? '')
		);

		try {
			await updateFile(index, vscode.Uri.file(first));
			await updateFile(index, vscode.Uri.file(second));
			assert.strictEqual(index.findSymbol(first, 4, 'TOKEN')?.inferredType, 'String');
		} finally {
			index.dispose();
		}
	});

	test('resolves qualified names assembled from nested namespace scopes', async () => {
		const file = path.join(root, 'workspace-index-qualified.rb');
		const source = [
			'module A',
			'  class B',
			'  end',
			'end',
			'class Explicit::Record',
			'end',
			'A::B',
			'Explicit::Record'
		].join('\n');
		const index = new WorkspaceIndex(async () => Buffer.from(source));

		try {
			await updateFile(index, vscode.Uri.file(file));
			assert.strictEqual(index.findSymbol(file, 7, 'A::B')?.kind, 'class');
			assert.strictEqual(index.findSymbol(file, 8, 'Explicit::Record')?.kind, 'class');
		} finally {
			index.dispose();
		}
	});

	test('preserves repeated and explicitly qualified namespace components', async () => {
		const first = path.join(root, 'workspace-index-repeated-use.rb');
		const second = path.join(root, 'workspace-index-repeated-definition.rb');
		const index = new WorkspaceIndex(async uri => Buffer.from(
			uri.fsPath === first
				? 'module A\n  module A\n    def read\n      TOKEN\n    end\n  end\nend'
				: 'module A\n  module A\n    TOKEN = 1\n  end\nend\nmodule A::B\n  ITEM = 2\nend'
		));

		try {
			await updateFile(index, vscode.Uri.file(first));
			await updateFile(index, vscode.Uri.file(second));
			assert.strictEqual(index.findSymbol(first, 4, 'TOKEN')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(second, 7, 'A::B::ITEM')?.kind, 'constant');
		} finally {
			index.dispose();
		}
	});

	test('searches every reopening of a matching namespace', async () => {
		const file = path.join(root, 'workspace-index-reopened.rb');
		const source = [
			'module Shared',
			'end',
			'module Shared',
			'  TOKEN = 1',
			'end',
			'module Shared',
			'  def read',
			'    TOKEN',
			'  end',
			'end'
		].join('\n');
		const index = new WorkspaceIndex(async () => Buffer.from(source));

		try {
			await updateFile(index, vscode.Uri.file(file));
			assert.strictEqual(index.findSymbol(file, 8, 'TOKEN')?.inferredType, 'Integer');
		} finally {
			index.dispose();
		}
	});

	test('does not let stale disk reads overwrite a newer document', async () => {
		const file = path.join(root, 'workspace-index-race.rb');
		let release: (() => void) | undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const index = new WorkspaceIndex(async () => {
			await gate;
			return Buffer.from('old_value = 1');
		});
		const uri = vscode.Uri.file(file);
		const staleRead = updateFile(index, uri);
		const document = {
			uri,
			getText: () => 'new_value = 2'
		} as vscode.TextDocument;

		try {
			await updateDocument(index, document);
			release?.();
			await staleRead;
			assert.strictEqual(index.findSymbol(file, 1, 'new_value')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(file, 1, 'old_value'), undefined);
		} finally {
			release?.();
			index.dispose();
		}
	});

	test('removes cached and pending files below a removed workspace folder', async () => {
		const removedRoot = path.join(root, 'workspace-removed');
		const file = path.join(removedRoot, 'removed.rb');
		const index = new WorkspaceIndex(async () => Buffer.from('stale = 1'));

		try {
			await updateFile(index, vscode.Uri.file(file));
			assert.strictEqual(index.findSymbol(file, 1, 'stale')?.kind, 'lvar');
			const operation = Reflect.get(index, 'removeFolder') as (folder: vscode.WorkspaceFolder) => void;
			Reflect.apply(operation, index, [{
				uri: vscode.Uri.file(removedRoot),
				name: 'removed',
				index: 1
			}]);
			assert.deepStrictEqual(index.getScopeAt(file, 1), []);
		} finally {
			index.dispose();
		}
	});

	test('invalidates an in-flight first read below a removed workspace folder', async () => {
		const removedRoot = path.join(root, 'workspace-removed-in-flight');
		const file = path.join(removedRoot, 'removed.rb');
		let release: (() => void) | undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const index = new WorkspaceIndex(async () => {
			await gate;
			return Buffer.from('stale = 1');
		});
		const operation = Reflect.get(index, 'removeFolder') as (folder: vscode.WorkspaceFolder) => void;

		try {
			const pendingRead = updateFile(index, vscode.Uri.file(file));
			Reflect.apply(operation, index, [{
				uri: vscode.Uri.file(removedRoot),
				name: 'removed-in-flight',
				index: 1
			}]);
			release?.();
			await pendingRead;

			assert.strictEqual(index.findSymbol(file, 1, 'stale'), undefined);
			assert.deepStrictEqual(index.getScopeAt(file, 1), []);
		} finally {
			release?.();
			index.dispose();
		}
	});
});
