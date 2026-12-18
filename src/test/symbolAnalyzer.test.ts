import * as assert from 'assert';
import { LineMap } from '../prismLoader';
import {
	analyzeHtmlRubySource,
	analyzeRubySource,
	ScopeNode,
	SymbolInfo
} from '../symbolAnalyzer';

function child(scope: ScopeNode, type: ScopeNode['type'], name?: string): ScopeNode {
	const result = scope.children.find(candidate =>
		candidate.type === type && (name === undefined || candidate.name === name));
	assert.ok(result, `missing ${type} scope${name ? ` ${name}` : ''}`);
	return result;
}

function findSymbol(scope: ScopeNode, name: string): SymbolInfo | undefined {
	const direct = scope.symbols.find(symbol => symbol.name === name);
	return direct ?? scope.children.map(item => findSymbol(item, name)).find(Boolean);
}

suite('Prism symbol analyzer', () => {
	test('builds nested scopes and keeps if locals in the method scope', async () => {
		const source = [
			'class Counter',
			'  def run',
			'    message = "this says end"',
			'    # 日本語コメント',
			'    if message',
			'      inside_if = 1',
			'      items.each do |item|',
			'        inside_block = item',
			'      end',
			'    end',
			'  end',
			'end'
		].join('\n');

		const table = await analyzeRubySource('counter.rb', source);
		const counter = child(table.rootScope, 'class', 'Counter');
		const run = child(counter, 'method', 'run');
		const block = child(run, 'block');

		assert.deepStrictEqual(run.symbols.map(symbol => symbol.name), ['message', 'inside_if']);
		assert.strictEqual(block.symbols[0].name, 'item');
		assert.strictEqual(block.symbols[0].kind, 'param');
		assert.strictEqual(block.symbols[1].name, 'inside_block');
		assert.strictEqual(counter.endLine, 12);
		assert.strictEqual(findSymbol(run, 'fake'), undefined);
	});

	test('does not let strings, heredocs, regexps, or multibyte text shift locations', async () => {
		const source = [
			'# 日本語のヘッダー',
			'def render',
			'  text = "end"',
			'  query = <<~SQL',
			'    select "end"',
			'  SQL',
			'  pattern = /def\\/.+end/',
			'  after = 1',
			'end'
		].join('\n');
		const table = await analyzeRubySource('locations.rb', source);
		const render = child(table.rootScope, 'method', 'render');

		assert.strictEqual(render.endLine, 9);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'text')?.line, 3);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'after')?.line, 8);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'after')?.column, 2);
		assert.strictEqual(render.symbols.length, 4);
	});

	test('maps Prism byte offsets to UTF-16 line columns', () => {
		const source = '日本語abc\nnext';
		const map = new LineMap(source);
		const offset = Buffer.byteLength('日本語abc', 'utf8');

		assert.deepStrictEqual(map.positionAt(offset), { line: 1, column: 6 });
		assert.deepStrictEqual(map.positionAt(offset + 1), { line: 2, column: 0 });
	});

	test('returns useful partial trees for incomplete source', async () => {
		const table = await analyzeRubySource(
			'incomplete.rb',
			'class Sample\ndef build\n  value = \nend'
		);
		const sample = child(table.rootScope, 'class', 'Sample');
		const build = child(sample, 'method', 'build');

		assert.strictEqual(sample.endLine, 4);
		assert.strictEqual(build.endLine, 4);
		assert.strictEqual(build.symbols.find(symbol => symbol.name === 'value')?.kind, 'lvar');
		assert.strictEqual(build.symbols.find(symbol => symbol.name === 'value')?.inferredType, undefined);
	});

	test('infers literals, constructors, and documented method returns', async () => {
		const source = [
			'class Repository',
			'  integer = 1',
			'  float = 1.5',
			'  string = "#{integer}"',
			'  symbol = :"state"',
			'  array = []',
			'  hash = {}',
			'  yes = true',
			'  no = false',
			'  db = SQLite3::Database.new(":memory:")',
			'  user = current_user',
			'  # @return [User]',
			'  def current_user',
			'  end',
			'end'
		].join('\n');
		const table = await analyzeRubySource('repository.rb', source);
		const repository = child(table.rootScope, 'class', 'Repository');
		const expected: Record<string, string> = {
			integer: 'Integer',
			float: 'Float',
			string: 'String',
			symbol: 'Symbol',
			array: 'Array',
			hash: 'Hash',
			yes: 'Boolean',
			no: 'Boolean',
			db: 'SQLite3::Database',
			user: 'User'
		};

		for (const [name, type] of Object.entries(expected)) {
			assert.strictEqual(repository.symbols.find(symbol => symbol.name === name)?.inferredType, type, name);
		}
	});

	test('preserves the first assignment and fills a later inferred type', async () => {
		const table = await analyzeRubySource('duplicates.rb', [
			'class Values',
			'  value = unknown',
			'  value = 42',
			'end'
		].join('\n'));
		const values = child(table.rootScope, 'class', 'Values');
		const symbols = values.symbols.filter(symbol => symbol.name === 'value');

		assert.strictEqual(symbols.length, 1);
		assert.strictEqual(symbols[0].line, 2);
		assert.strictEqual(symbols[0].inferredType, 'Integer');
	});

	test('attaches only contiguous preceding comments', async () => {
		const source = [
			'# unrelated comment',
			'',
			'# 口座操作',
			'# @note PicoRuby compatible',
			'class Account < Base::Account',
			'  # 引き出し',
			'  # @return [Integer]',
			'  def withdraw(amount)',
			'  end',
			'  # アクセストークン',
			'  TOKEN = "secret"',
			'end'
		].join('\n');
		const table = await analyzeRubySource('account.rb', source);
		const account = table.rootScope.symbols.find(symbol => symbol.name === 'Account');
		const accountScope = child(table.rootScope, 'class', 'Account');
		const withdraw = accountScope.symbols.find(symbol => symbol.name === 'withdraw');
		const token = accountScope.symbols.find(symbol => symbol.name === 'TOKEN');

		assert.strictEqual(account?.rawComment, '口座操作\n@note PicoRuby compatible');
		assert.strictEqual(account?.superClass, 'Base::Account');
		assert.strictEqual(withdraw?.rawComment, '引き出し\n@return [Integer]');
		assert.deepStrictEqual(withdraw?.params, ['amount']);
		assert.strictEqual(token?.rawComment, 'アクセストークン');
		assert.ok(!account?.rawComment?.includes('unrelated'));
	});

	test('maps embedded Ruby scopes and symbols to HTML source lines', async () => {
		const table = await analyzeHtmlRubySource('index.html', [
			'<html>',
			'<script type="text/ruby">',
			'class Embedded',
			'  value = 1',
			'end',
			'</script>',
			'<script type="text/javascript">def ignored; end</script>',
			'<script data-kind="test" type=\'text/picoruby\'>module Extra',
			'end</script>',
			'</html>'
		].join('\n'));
		const embedded = child(table.rootScope, 'class', 'Embedded');
		const extra = child(table.rootScope, 'module', 'Extra');

		assert.strictEqual(embedded.startLine, 3);
		assert.strictEqual(embedded.endLine, 5);
		assert.strictEqual(embedded.symbols.find(symbol => symbol.name === 'value')?.line, 4);
		assert.strictEqual(extra.startLine, 8);
		assert.strictEqual(extra.endLine, 9);
		assert.strictEqual(findSymbol(table.rootScope, 'ignored'), undefined);
	});
});
