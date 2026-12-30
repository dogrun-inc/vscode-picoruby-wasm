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

	test('keeps the chronologically latest assignment type after deferred inference', async () => {
		const source = [
			'# @return [String]',
			'def build',
			'end',
			'value = build',
			'value = 42',
			'value = unknown',
			'last = 1'
		].join('\n');
		const table = await analyzeRubySource('latest-type.rb', source);
		const value = table.rootScope.symbols.find(symbol => symbol.name === 'value');

		assert.strictEqual(value?.line, 4);
		assert.strictEqual(value?.inferredType, undefined);
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'last')?.inferredType, 'Integer');
	});

	test('extracts complete method names with separators, receivers, setters, and operators', async () => {
		const source = [
			'class Store',
			'  def run; end',
			'  def save!; end',
			'  def value=(new_value); end',
			'  def self.find?; end',
			'  def Wallet.credit; end',
			'  def [](key); end',
			'  def +(other); end',
			'end'
		].join('\n');
		const table = await analyzeRubySource('method-names.rb', source);
		const store = child(table.rootScope, 'class', 'Store');

		assert.deepStrictEqual(
			store.symbols.filter(symbol => symbol.kind === 'method').map(symbol => symbol.name),
			['run', 'save!', 'value=', 'self.find?', 'Wallet.credit', '[]', '+']
		);
		assert.deepStrictEqual(store.symbols.find(symbol => symbol.name === 'value=')?.params, ['new_value']);
		assert.deepStrictEqual(store.children.map(scope => scope.name), [
			'run',
			'save!',
			'value=',
			'self.find?',
			'Wallet.credit',
			'[]',
			'+'
		]);
	});

	test('infers predicate and bang method returns with Prism method names', async () => {
		const source = [
			'# @return [User]',
			'def current_user?',
			'end',
			'# @return [Record]',
			'def save!',
			'end',
			'direct_predicate = current_user?',
			'self_predicate = self.current_user?',
			'direct_bang = save!',
			'self_bang = self.save!'
		].join('\n');
		const table = await analyzeRubySource('predicate.rb', source);

		assert.strictEqual(findSymbol(table.rootScope, 'direct_predicate')?.inferredType, 'User');
		assert.strictEqual(findSymbol(table.rootScope, 'self_predicate')?.inferredType, 'User');
		assert.strictEqual(findSymbol(table.rootScope, 'direct_bang')?.inferredType, 'Record');
		assert.strictEqual(findSymbol(table.rootScope, 'self_bang')?.inferredType, 'Record');
	});

	test('preserves locations through Ruby literal and control syntax', async () => {
		const source = [
			'# 日本語',
			'def render(text, values)',
			'  literal = "end"',
			'  quoted = :"first',
			'second"',
			'  pattern = /def\\/.+end/',
			'  content = <<~SQL',
			'    class Hidden',
			'    end',
			'  SQL',
			'  values.each do |item|',
			'    inside = item',
			'  end',
			'  after = 1',
			'end'
		].join('\n');
		const table = await analyzeRubySource('literal-locations.rb', source);
		const render = child(table.rootScope, 'method', 'render');
		const block = child(render, 'block');

		assert.strictEqual(render.endLine, 15);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'quoted')?.line, 4);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'after')?.line, 14);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'after')?.column, 2);
		assert.deepStrictEqual(block.symbols.map(symbol => symbol.name), ['item', 'inside']);
		assert.strictEqual(findSymbol(table.rootScope, 'Hidden'), undefined);
	});

	test('creates an isolated scope for arrow lambda parameters and assignments', async () => {
		const source = [
			'class Handler',
			'  outside = 1',
			'  handler = ->(argument, keyword: true, **options, &block) {',
			'    inner = argument',
			'    outside = 2',
			'  }',
			'end'
		].join('\n');
		const table = await analyzeRubySource('lambda.rb', source);
		const handlerClass = child(table.rootScope, 'class', 'Handler');
		const lambda = child(handlerClass, 'block');

		assert.deepStrictEqual(
			lambda.symbols.map(symbol => symbol.name),
			['argument', 'keyword', 'options', 'block', 'inner']
		);
		assert.strictEqual(lambda.symbols.find(symbol => symbol.name === 'argument')?.kind, 'param');
		assert.strictEqual(lambda.symbols.find(symbol => symbol.name === 'inner')?.line, 4);
		assert.deepStrictEqual(handlerClass.symbols.map(symbol => symbol.name), ['outside', 'handler']);
		assert.strictEqual(handlerClass.symbols.find(symbol => symbol.name === 'outside')?.inferredType, 'Integer');
	});

	test('uses Prism target depth for local variables in parallel assignments', async () => {
		const source = [
			'def update(items, pair)',
			'  value = 1',
			'  items.each do',
			'    value, fresh = pair',
			'  end',
			'end'
		].join('\n');
		const table = await analyzeRubySource('parallel-assignment.rb', source);
		const update = child(table.rootScope, 'method', 'update');
		const block = child(update, 'block');

		assert.ok(update.symbols.some(symbol => symbol.name === 'value'));
		assert.strictEqual(update.symbols.filter(symbol => symbol.name === 'value').length, 1);
		assert.strictEqual(block.symbols.find(symbol => symbol.name === 'value'), undefined);
		assert.deepStrictEqual(block.symbols.map(symbol => symbol.name), ['fresh']);
		assert.strictEqual(block.symbols.find(symbol => symbol.name === 'fresh')?.kind, 'lvar');
	});

	test('separates class-object instance variables from instance-method variables', async () => {
		const source = [
			'class Store',
			'  @value = 1',
			'  def self.class_reader',
			'    @singleton = :class',
			'  end',
			'  def instance_reader',
			'    @value = "instance"',
			'  end',
			'end'
		].join('\n');
		const table = await analyzeRubySource('instance-variables.rb', source);
		const store = child(table.rootScope, 'class', 'Store');
		const classReader = child(store, 'method', 'self.class_reader');
		const instanceReader = child(store, 'method', 'instance_reader');

		assert.strictEqual(store.symbols.find(symbol => symbol.name === '@value')?.inferredType, 'Integer');
		assert.strictEqual(classReader.symbols.find(symbol => symbol.name === '@singleton')?.inferredType, 'Symbol');
		assert.strictEqual(instanceReader.symbols.find(symbol => symbol.name === '@value')?.inferredType, 'String');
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

	test('maps embedded Ruby UTF-8 line offsets and first-line UTF-16 columns', async () => {
		const source = [
			'<p>日本語🙂</p><script type="text/ruby">class Inline; end</script>',
			'<script type="text/picoruby">',
			'  module Next',
			'  end',
			'</script>'
		].join('\n');
		const table = await analyzeHtmlRubySource('inline.html', source);
		const inline = table.rootScope.symbols.find(symbol => symbol.name === 'Inline');
		const inlineScope = child(table.rootScope, 'class', 'Inline');
		const next = child(table.rootScope, 'module', 'Next');

		assert.strictEqual(inline?.line, 1);
		assert.strictEqual(inline?.column, source.indexOf('class Inline') + 'class '.length);
		assert.strictEqual(inlineScope.startLine, 1);
		assert.strictEqual(next.startLine, 3);
		assert.strictEqual(next.endLine, 4);
	});
});
