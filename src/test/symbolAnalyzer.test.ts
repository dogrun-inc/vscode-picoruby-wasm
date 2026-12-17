import * as assert from 'assert';
import { analyzeHtmlRubySource, analyzeRubySource, ScopeNode, SymbolInfo } from '../symbolAnalyzer';

function child(scope: ScopeNode, type: ScopeNode['type'], name?: string): ScopeNode {
	const result = scope.children.find(candidate => candidate.type === type && (name === undefined || candidate.name === name));
	assert.ok(result, `missing ${type} scope${name ? ` ${name}` : ''}`);
	return result;
}

function findSymbol(scope: ScopeNode, name: string): SymbolInfo | undefined {
	const direct = scope.symbols.find(symbol => symbol.name === name);
	return direct ?? scope.children.map(item => findSymbol(item, name)).find(Boolean);
}

const testSuite = typeof suite === 'undefined' ? describe : suite;

testSuite('Symbol analyzer', () => {
	test('tracks nested scopes without treating strings or comments as code', () => {
		const source = [
			'class Counter',
			'  def run',
			'    message = "this is end"',
			'    # def fake',
			'    if message',
			'      inside_if = 1',
			'      items.each do |item|',
			'        inside_block = item',
			'      end',
			'    end',
			'  end',
			'end'
		].join('\n');

		const table = analyzeRubySource('counter.rb', source);
		const counter = child(table.rootScope, 'class', 'Counter');
		const run = child(counter, 'method', 'run');
		const block = child(run, 'block');

		assert.deepStrictEqual(run.symbols.map(symbol => symbol.name), ['message', 'inside_if']);
		assert.strictEqual(block.symbols[0].name, 'item');
		assert.ok(block.endLine > block.startLine);
		assert.strictEqual(counter.endLine, 12);
		assert.strictEqual(findSymbol(run, 'fake'), undefined);
	});

	test('returns a scope tree for incomplete source', () => {
		const table = analyzeRubySource('incomplete.rb', 'class Sample\ndef build\n  value = 1');
		const sample = child(table.rootScope, 'class', 'Sample');
		const build = child(sample, 'method', 'build');

		assert.strictEqual(sample.endLine, 3);
		assert.strictEqual(build.endLine, 3);
		assert.strictEqual(build.symbols.find(symbol => symbol.name === 'value')?.inferredType, 'Integer');
	});

	test('infers literals, constructors, and documented method returns', () => {
		const source = [
			'class Repository',
			'  # @return [User]',
			'  def current_user',
			'  end',
			'  @count = 0',
			'  db = SQLite3::Database.new(":memory:")',
			'  items = []',
			'  user = current_user',
			'end'
		].join('\n');
		const table = analyzeRubySource('repository.rb', source);

		assert.strictEqual(findSymbol(table.rootScope, '@count')?.inferredType, 'Integer');
		assert.strictEqual(findSymbol(table.rootScope, 'db')?.inferredType, 'SQLite3::Database');
		assert.strictEqual(findSymbol(table.rootScope, 'items')?.inferredType, 'Array');
		assert.strictEqual(findSymbol(table.rootScope, 'user')?.inferredType, 'User');
	});

	test('attaches contiguous comments to class and method definitions', () => {
		const source = [
			'# Account operations.',
			'# @note PicoRuby compatible',
			'class Account',
			'  # Withdraws money.',
			'  # @return [Integer]',
			'  def withdraw',
			'  end',
			'end'
		].join('\n');
		const table = analyzeRubySource('account.rb', source);
		const account = table.rootScope.symbols.find(symbol => symbol.name === 'Account');
		const withdraw = child(table.rootScope, 'class', 'Account').symbols.find(symbol => symbol.name === 'withdraw');

		assert.strictEqual(account?.rawComment, 'Account operations.\n@note PicoRuby compatible');
		assert.strictEqual(withdraw?.rawComment, 'Withdraws money.\n@return [Integer]');
		assert.deepStrictEqual(withdraw?.params, []);
	});

	test('preserves HTML line offsets across embedded Ruby scripts', () => {
		const table = analyzeHtmlRubySource('index.html', [
			'<html>',
			'<script type="text/ruby">',
			'class Embedded',
			'end',
			'</script>',
			'<script type="text/javascript">def ignored; end</script>',
			'<script data-kind="test" type=\'text/ruby\'>module Extra',
			'end</script>',
			'</html>'
		].join('\n'));

		const embedded = child(table.rootScope, 'class', 'Embedded');
		const extra = child(table.rootScope, 'module', 'Extra');
		assert.strictEqual(embedded.startLine, 3);
		assert.strictEqual(embedded.endLine, 4);
		assert.strictEqual(extra.startLine, 7);
		assert.strictEqual(extra.endLine, 8);
		assert.strictEqual(findSymbol(table.rootScope, 'ignored'), undefined);
	});

	test('tokenizes literals and ignores keywords inside strings, regexps, and comments', () => {
		const source = [
			'# opening comment',
			"class LiteralSample",
			"  def literals",
			"    single = 'escaped \\' end'",
			'    double = "escaped \\" def"',
			'    pattern = /end[\\/]def/ix',
			'    quotient = total / 2',
			'    label = :ready!',
			'    quoted = :"quoted symbol"',
			'    value = 0x10 + 0b11 + 0o7',
			'    exponent = 1.2e+3',
			'  end # def ignored',
			'end'
		].join('\r\n');
		const table = analyzeRubySource('literals.rb', source);
		const sample = child(table.rootScope, 'class', 'LiteralSample');
		const method = child(sample, 'method', 'literals');

		assert.deepStrictEqual(
			method.symbols.map(symbol => symbol.inferredType),
			['String', 'String', 'String', undefined, 'Symbol', 'Symbol', 'Integer', 'Float']
				.slice(0, method.symbols.length)
		);
		assert.strictEqual(method.endLine, 12);
		assert.strictEqual(findSymbol(table.rootScope, 'ignored'), undefined);
		assert.strictEqual(method.symbols.find(symbol => symbol.name === 'value')?.column, 4);
	});

	test('preserves positions after multiline quoted symbols', () => {
		const source = [
			'def render',
			'  label = :"first',
			'  second"',
			'  after = 1',
			'end',
			'def next_method',
			'end'
		].join('\n');
		const table = analyzeRubySource('quoted-symbol.rb', source);
		const render = child(table.rootScope, 'method', 'render');
		const nextMethod = child(table.rootScope, 'method', 'next_method');

		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'label')?.line, 2);
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'label')?.inferredType, 'Symbol');
		assert.strictEqual(render.symbols.find(symbol => symbol.name === 'after')?.line, 4);
		assert.strictEqual(render.endLine, 5);
		assert.strictEqual(nextMethod.startLine, 6);
		assert.strictEqual(nextMethod.endLine, 7);
		assert.strictEqual(nextMethod.symbols[0], undefined);
	});

	test('records definition variants, parameters, superclasses, and local variable kinds', () => {
		const source = [
			'class Base',
			'end',
			'module Models::Storage',
			'end',
			'class Child::Record < Models::Base',
			'  def parse(value = build(1), **options, &block)',
			'  end',
			'  def save! output, mode: nil',
			'  end',
			'  def self.find?',
			'  end',
			'  @@total = 1',
			'  @cache = {}',
			'  LIMIT = 10',
			'end',
			'class',
			'def',
			'ignored = true'
		].join('\n');
		const table = analyzeRubySource('definitions.rb', source);
		const recordSymbol = table.rootScope.symbols.find(symbol => symbol.name === 'Child::Record');
		const record = child(table.rootScope, 'class', 'Child::Record');

		assert.strictEqual(recordSymbol?.superClass, 'Models::Base');
		assert.deepStrictEqual(
			record.symbols.filter(symbol => symbol.kind === 'method').map(symbol => symbol.name),
			['parse', 'save!', 'self.find?']
		);
		assert.deepStrictEqual(record.symbols.find(symbol => symbol.name === 'parse')?.params, ['value', 'options', 'block']);
		assert.deepStrictEqual(record.symbols.find(symbol => symbol.name === 'save!')?.params, ['output', 'mode']);
		assert.strictEqual(record.symbols.find(symbol => symbol.name === '@@total')?.kind, 'cvar');
		assert.strictEqual(record.symbols.find(symbol => symbol.name === '@cache')?.kind, 'ivar');
		assert.strictEqual(record.symbols.find(symbol => symbol.name === 'LIMIT')?.kind, 'constant');
	});

	test('tracks operator method definitions as method scopes', () => {
		const source = [
			'class Store',
			'  def [](key)',
			'  end',
			'  def []=(key, value)',
			'  end',
			'  def +(other)',
			'  end',
			'  def +@',
			'  end',
			'  def !',
			'  end',
			'  def regular',
			'  end',
			'end',
			'def outside',
			'end'
		].join('\n');
		const table = analyzeRubySource('operators.rb', source);
		const store = child(table.rootScope, 'class', 'Store');

		assert.deepStrictEqual(store.symbols.map(symbol => symbol.name), ['[]', '[]=', '+', '+@', '!', 'regular']);
		assert.strictEqual(store.endLine, 14);
		assert.strictEqual(child(store, 'method', '[]').endLine, 3);
		assert.strictEqual(child(store, 'method', '[]=').endLine, 5);
		assert.strictEqual(child(store, 'method', '+').endLine, 7);
		assert.strictEqual(child(store, 'method', '+@').endLine, 9);
		assert.strictEqual(child(store, 'method', '!').endLine, 11);
		assert.strictEqual(child(table.rootScope, 'method', 'outside').endLine, 16);
	});

	test('records singleton methods with arbitrary and namespaced receivers', () => {
		const source = [
			'class Service',
			'  def service.charge?(amount)',
			'  end',
			'  def Wallet.credit(amount)',
			'  end',
			'  def Payments::Wallet.debit amount',
			'  end',
			'  def Wallet::refund(amount)',
			'  end',
			'end'
		].join('\n');
		const table = analyzeRubySource('singleton.rb', source);
		const service = child(table.rootScope, 'class', 'Service');
		const expected = [
			['service.charge?', ['amount']],
			['Wallet.credit', ['amount']],
			['Payments::Wallet.debit', ['amount']],
			['Wallet::refund', ['amount']]
		] as const;

		for (const [name, params] of expected) {
			const symbol = service.symbols.find(candidate => candidate.name === name);
			assert.ok(symbol);
			assert.deepStrictEqual(symbol.params, [...params]);
			assert.strictEqual(symbol.kind, 'method');
			assert.strictEqual(child(service, 'method', name).name, name);
		}
		assert.strictEqual(service.symbols.find(symbol => symbol.name === 'service.charge?')?.column, 14);
	});

	test('records attached setter method suffixes without treating them as assignments', () => {
		const source = [
			'class Store',
			'  def value=(new_value)',
			'    @value = new_value',
			'  end',
			'  def self.cache=(new_cache)',
			'    @@cache = new_cache',
			'  end',
			'end',
			'def spaced = 1'
		].join('\n');
		const table = analyzeRubySource('setter-methods.rb', source);
		const store = child(table.rootScope, 'class', 'Store');
		const setter = store.symbols.find(symbol => symbol.name === 'value=');
		const singletonSetter = store.symbols.find(symbol => symbol.name === 'self.cache=');
		const spaced = table.rootScope.symbols.find(symbol => symbol.name === 'spaced');

		assert.strictEqual(setter?.kind, 'method');
		assert.deepStrictEqual(setter?.params, ['new_value']);
		assert.strictEqual(singletonSetter?.kind, 'method');
		assert.deepStrictEqual(singletonSetter?.params, ['new_cache']);
		assert.strictEqual(store.symbols.find(symbol => symbol.name === 'value'), undefined);
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'new_value'), undefined);
		assert.strictEqual(spaced?.kind, 'method');
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'spaced='), undefined);
		assert.strictEqual(child(store, 'method', 'value=').endLine, 4);
		assert.strictEqual(child(store, 'method', 'self.cache=').endLine, 7);
	});

	test('tracks singleton class scopes without closing their enclosing class early', () => {
		const source = [
			'class Example',
			'  class << self',
			'    def helper',
			'    end',
			'  end',
			'  def instance_method',
			'  end',
			'  class << Config::Target',
			'    def configured?',
			'    end',
			'  end',
			'end',
			'def outside',
			'end'
		].join('\n');
		const table = analyzeRubySource('singleton-class.rb', source);
		const example = child(table.rootScope, 'class', 'Example');
		const selfClass = child(example, 'class', '<< self');
		const targetClass = child(example, 'class', '<< Config::Target');

		assert.strictEqual(example.endLine, 12);
		assert.deepStrictEqual(example.symbols.map(symbol => symbol.name), ['instance_method']);
		assert.strictEqual(selfClass.endLine, 5);
		assert.strictEqual(targetClass.endLine, 11);
		assert.strictEqual(child(selfClass, 'method', 'helper').endLine, 4);
		assert.strictEqual(child(targetClass, 'method', 'configured?').endLine, 10);
		assert.strictEqual(child(table.rootScope, 'method', 'outside').endLine, 14);
	});

	test('only treats a method-name-adjacent parenthesis as the parameter opener', () => {
		const source = [
			'def configure value = build(1)',
			'end',
			'def transform(input = wrap(1), mode: decorate(2))',
			'end',
			'def create(value)',
			'end'
		].join('\n');
		const table = analyzeRubySource('parameters.rb', source);

		assert.deepStrictEqual(
			table.rootScope.symbols.map(symbol => [symbol.name, symbol.params]),
			[
				['configure', ['value']],
				['transform', ['input', 'mode']],
				['create', ['value']]
			]
		);
	});

	test('keeps multiline strings opaque through LF, CRLF, and escaped newlines', () => {
		const source = [
			'def render',
			'  first = "plain',
			'    end',
			'    def fake"',
			'  second = \'crlf',
			'    end\'',
			'  third = "continued\\',
			'    end still quoted"',
			'  fourth = "escaped \\"end\\" text"',
			'  @after = 1',
			'end'
		].join('\r\n');
		const table = analyzeRubySource('multiline-string.rb', source);
		const method = child(table.rootScope, 'method', 'render');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'first',
			'second',
			'third',
			'fourth',
			'@after'
		]);
		assert.ok(method.symbols.every(symbol => symbol.inferredType === 'String' || symbol.inferredType === 'Integer'));
		assert.strictEqual(method.endLine, 11);
		assert.strictEqual(method.children.length, 0);
	});

	test('keeps interpolation expressions inside strings opaque', () => {
		const source = [
			'def render(value)',
			'  simple = "#{value}"',
			'  nested = "#{format("end")}"',
			'  deeper = "#{wrap(format(\'def\', "#{value}"))}"',
			'  escaped = "\\#{not_interpolated}"',
			'  after = 1',
			'end'
		].join('\n');
		const table = analyzeRubySource('interpolation.rb', source);
		const method = child(table.rootScope, 'method', 'render');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'value',
			'simple',
			'nested',
			'deeper',
			'escaped',
			'after'
		]);
		assert.strictEqual(method.endLine, 7);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['render']);
	});

	test('keeps heredoc bodies opaque through matching terminators', () => {
		const source = [
			'def render',
			'  plain = <<PLAIN',
			'class Fake',
			'  def hidden',
			'    end',
			'  end',
			'end',
			'PLAIN',
			'  squiggly = <<~"END-MARKER"',
			'    module Hidden',
			'    END-MARKER',
			'  dash = <<-\'FINISH\'',
			'  if false',
			'    hidden = 1',
			'  FINISH',
			'  values = call(<<A, <<~B)',
			'end',
			'A',
			'  def hidden_again',
			'B',
			'  after = 1',
			'end'
		].join('\n');
		const table = analyzeRubySource('heredocs.rb', source);
		const method = child(table.rootScope, 'method', 'render');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'plain',
			'squiggly',
			'dash',
			'values',
			'after'
		]);
		assert.deepStrictEqual(method.children, []);
		assert.strictEqual(method.endLine, 22);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['render']);
	});

	test('distinguishes heredocs from shifts and neutralizes keyword terminators', () => {
		const source = [
			'def process(item, object)',
			'  mask = 1 << 8',
			'  shifted = object<<item',
			'  keyword = <<\'end\'',
			'class Hidden',
			'end',
			'  command = <<`do`',
			'module Hidden',
			'`do` not executed here',
			'do',
			'  after = true',
			'end'
		].join('\n');
		const table = analyzeRubySource('heredoc-context.rb', source);
		const method = child(table.rootScope, 'method', 'process');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'item',
			'object',
			'mask',
			'shifted',
			'keyword',
			'command',
			'after'
		]);
		assert.strictEqual(method.endLine, 12);
		assert.deepStrictEqual(method.children, []);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['process']);
	});

	test('keeps multiline regular expressions opaque through LF, CRLF, and escaped newlines', () => {
		const source = [
			'def match',
			'  first = /plain',
			'    end',
			'    def fake/im',
			'  second = /continued\\',
			'    end still quoted/x',
			'  third = /class[\\/]end',
			'    def still_quoted/',
			'  @after = 1',
			'end'
		].join('\r\n');
		const table = analyzeRubySource('multiline-regexp.rb', source);
		const method = child(table.rootScope, 'method', 'match');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'first',
			'second',
			'third',
			'@after'
		]);
		assert.strictEqual(method.endLine, 10);
		assert.strictEqual(method.children.length, 0);
		assert.strictEqual(method.symbols.find(symbol => symbol.name === 'fake'), undefined);
		assert.strictEqual(method.symbols.find(symbol => symbol.name === 'still_quoted'), undefined);
	});

	test('recognizes regular expressions after conditional keywords', () => {
		const source = [
			'def match(text, status)',
			'  if /end/ =~ text',
			'    from_if = true',
			'  end',
			'  unless /def/.match(text)',
			'    from_unless = true',
			'  end',
			'  case status',
			'  when /end|def/',
			'    from_when = true',
			'  end',
			'  after = true',
			'end'
		].join('\n');
		const table = analyzeRubySource('conditional-regexp.rb', source);
		const method = child(table.rootScope, 'method', 'match');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'text',
			'status',
			'from_if',
			'from_unless',
			'from_when',
			'after'
		]);
		assert.strictEqual(method.endLine, 13);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['match']);
	});

	test('handles control structures without creating local scopes', () => {
		const source = [
			'def process(values)',
			'  if values',
			'    from_if = true',
			'  end',
			'  unless false',
			'    from_unless = 2',
			'  else',
			'    from_else = 3',
			'  end',
			'  while ready?',
			'    from_while = 4',
			'  end',
			'  until stopped?',
			'    from_until = 5',
			'  end',
			'  for item in values',
			'    from_for = item',
			'  end',
			'  after_for = item',
			'  begin',
			'    from_begin = 6',
			'  end',
			'  case status',
			'  when :open',
			'    from_case = 7',
			'  end',
			'  postfix = 8 if enabled',
			'end'
		].join('\n');
		const table = analyzeRubySource('controls.rb', source);
		const method = child(table.rootScope, 'method', 'process');

		assert.deepStrictEqual(method.children, []);
		assert.deepStrictEqual(
			method.symbols.filter(symbol => symbol.kind === 'lvar').map(symbol => symbol.name),
			['from_if', 'from_unless', 'from_else', 'from_while', 'from_until', 'item', 'from_for', 'after_for', 'from_begin', 'from_case', 'postfix']
		);
	});

	test('does not treat keyword hash labels as scope syntax', () => {
		const source = [
			'def configure',
			'  options = { end: 1, class: 2, if: 3, do: 4 }',
			'  after = true',
			'end'
		].join('\n');
		const table = analyzeRubySource('keyword-labels.rb', source);
		const method = child(table.rootScope, 'method', 'configure');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), ['options', 'after']);
		assert.strictEqual(method.endLine, 4);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['configure']);
	});

	test('tracks parenthesized conditional expressions as scoped control structures', () => {
		const source = [
			'def choose(ready, fallback)',
			'  value = (if ready',
			'    from_if = 1',
			'  else',
			'    from_else = 2',
			'  end)',
			'  alternate = (unless fallback',
			'    from_unless = 3',
			'  end)',
			'  postfix = 4 if ready',
			'  after = 5',
			'end'
		].join('\n');
		const table = analyzeRubySource('parenthesized-conditions.rb', source);
		const method = child(table.rootScope, 'method', 'choose');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'ready',
			'fallback',
			'value',
			'from_if',
			'from_else',
			'alternate',
			'from_unless',
			'postfix',
			'after'
		]);
		assert.strictEqual(method.endLine, 12);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['choose']);
	});

	test('tracks conditional expressions after array and comma boundaries', () => {
		const source = [
			'def choose(ready)',
			'  values = [if ready',
			'    from_array_if = 1',
			'  end]',
			'  pair = [0, unless ready',
			'    from_comma_unless = 2',
			'  end]',
			'  after = true',
			'end'
		].join('\n');
		const table = analyzeRubySource('expression-conditionals.rb', source);
		const method = child(table.rootScope, 'method', 'choose');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'ready',
			'values',
			'from_array_if',
			'pair',
			'from_comma_unless',
			'after'
		]);
		assert.strictEqual(method.endLine, 9);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['choose']);
	});

	test('does not treat receiver-qualified end methods as scope terminators', () => {
		const source = [
			'def run(range, object)',
			'  dotted = range.end',
			'  safe = range&.end',
			'  namespaced = object::end',
			'  after = true',
			'end'
		].join('\n');
		const table = analyzeRubySource('qualified-end.rb', source);
		const method = child(table.rootScope, 'method', 'run');

		assert.deepStrictEqual(method.symbols.map(symbol => symbol.name), [
			'range',
			'object',
			'dotted',
			'safe',
			'namespaced',
			'after'
		]);
		assert.strictEqual(method.endLine, 6);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['run']);
	});

	test('distinguishes brace blocks from hash and array delimiters', () => {
		const source = [
			'def transform(items)',
			'  hashes = {one: {nested: true}}',
			'  items.map { |item, @captured|',
			'    [item, {key: item}]',
			'  }',
			'  while ready? do',
			'    loop_value = 1',
			'  end',
			'end'
		].join('\n');
		const table = analyzeRubySource('blocks.rb', source);
		const method = child(table.rootScope, 'method', 'transform');
		const block = child(method, 'block');

		assert.strictEqual(method.children.length, 1);
		assert.deepStrictEqual(block.symbols.map(symbol => symbol.name), ['item', '@captured']);
		assert.strictEqual(block.endLine, 5);
		assert.ok(method.symbols.some(symbol => symbol.name === 'loop_value'));
		assert.strictEqual(method.symbols.find(symbol => symbol.name === 'hashes')?.inferredType, 'Hash');
	});

	test('only parses block parameters at the opening pipe', () => {
		const source = [
			'def transform(items, mask)',
			'  items.map do |do_item|',
			'    combined = do_item | mask',
			'  end',
			'  items.map { |brace_item| brace_item | mask }',
			'  items.each do',
			'    no_params = true',
			'  end',
			'end'
		].join('\n');
		const table = analyzeRubySource('block-params.rb', source);
		const method = child(table.rootScope, 'method', 'transform');
		const doBlock = method.children[0];
		const braceBlock = method.children[1];
		const noParamsBlock = method.children[2];

		assert.deepStrictEqual(doBlock.symbols.map(symbol => symbol.name), ['do_item', 'combined']);
		assert.deepStrictEqual(braceBlock.symbols.map(symbol => symbol.name), ['brace_item']);
		assert.deepStrictEqual(noParamsBlock.symbols.map(symbol => symbol.name), ['no_params']);
		assert.strictEqual(doBlock.symbols.find(symbol => symbol.name === 'do_item')?.kind, 'param');
		assert.strictEqual(doBlock.symbols.find(symbol => symbol.name === 'mask'), undefined);
		assert.strictEqual(braceBlock.symbols.find(symbol => symbol.name === 'mask'), undefined);
	});

	test('recognizes brace blocks after predicate and bang method suffixes', () => {
		const source = [
			'def transform(items)',
			'  items.select! { |item|',
			'    selected = item',
			'  }',
			'  items.ready? { |item|',
			'    checked = item',
			'  }',
			'  items.select ! {',
			'    separated = true',
			'  }',
			'  after = true',
			'end'
		].join('\n');
		const table = analyzeRubySource('suffixed-blocks.rb', source);
		const method = child(table.rootScope, 'method', 'transform');
		const bangBlock = method.children[0];
		const predicateBlock = method.children[1];

		assert.strictEqual(method.children.length, 2);
		assert.deepStrictEqual(bangBlock.symbols.map(symbol => symbol.name), ['item', 'selected']);
		assert.deepStrictEqual(predicateBlock.symbols.map(symbol => symbol.name), ['item', 'checked']);
		assert.ok(method.symbols.some(symbol => symbol.name === 'separated'));
		assert.ok(method.symbols.some(symbol => symbol.name === 'after'));
	});

	test('infers every supported assignment form and defers documented returns', () => {
		const source = [
			'# @return [Product]',
			'def product',
			'end',
			'method_value = self.product',
			'float_value = 3.14',
			'string_value = "value"',
			'symbol_value = :value',
			'array_value = [1]',
			'hash_value = {}',
			'true_value = true',
			'false_value = false',
			'instance_value = Thing.new',
			'nil_value = nil',
			'# Constant documentation',
			'VALUE = 1'
		].join('\n');
		const table = analyzeRubySource('inference.rb', source);

		assert.strictEqual(findSymbol(table.rootScope, 'method_value')?.inferredType, 'Product');
		assert.strictEqual(findSymbol(table.rootScope, 'float_value')?.inferredType, 'Float');
		assert.strictEqual(findSymbol(table.rootScope, 'string_value')?.inferredType, 'String');
		assert.strictEqual(findSymbol(table.rootScope, 'symbol_value')?.inferredType, 'Symbol');
		assert.strictEqual(findSymbol(table.rootScope, 'array_value')?.inferredType, 'Array');
		assert.strictEqual(findSymbol(table.rootScope, 'hash_value')?.inferredType, 'Hash');
		assert.strictEqual(findSymbol(table.rootScope, 'true_value')?.inferredType, 'Boolean');
		assert.strictEqual(findSymbol(table.rootScope, 'false_value')?.inferredType, 'Boolean');
		assert.strictEqual(findSymbol(table.rootScope, 'instance_value')?.inferredType, 'Thing');
		assert.strictEqual(findSymbol(table.rootScope, 'nil_value')?.inferredType, undefined);
		assert.strictEqual(findSymbol(table.rootScope, 'VALUE')?.rawComment, 'Constant documentation');
	});

	test('distinguishes base-prefixed integers from decimal exponents', () => {
		const source = [
			'hex_upper = 0xFE',
			'hex_lower = 0xdead',
			'binary = 0b1011',
			'octal = 0o17',
			'decimal_exponent = 1e3',
			'decimal_float = 3.14'
		].join('\n');
		const table = analyzeRubySource('numbers.rb', source);

		assert.strictEqual(findSymbol(table.rootScope, 'hex_upper')?.inferredType, 'Integer');
		assert.strictEqual(findSymbol(table.rootScope, 'hex_lower')?.inferredType, 'Integer');
		assert.strictEqual(findSymbol(table.rootScope, 'binary')?.inferredType, 'Integer');
		assert.strictEqual(findSymbol(table.rootScope, 'octal')?.inferredType, 'Integer');
		assert.strictEqual(findSymbol(table.rootScope, 'decimal_exponent')?.inferredType, 'Float');
		assert.strictEqual(findSymbol(table.rootScope, 'decimal_float')?.inferredType, 'Float');
	});

	test('uses predicate and bang suffixes for documented method return inference', () => {
		const source = [
			'# @return [User]',
			'def current_user?',
			'end',
			'# @return [Record]',
			'def save!',
			'end',
			'# @return [Session]',
			'def current_session',
			'end',
			'direct_predicate = current_user?',
			'self_predicate = self.current_user?',
			'direct_bang = save!',
			'self_bang = self.save!',
			'plain = current_session',
			'unknown = undocumented!'
		].join('\n');
		const table = analyzeRubySource('predicate.rb', source);

		assert.strictEqual(findSymbol(table.rootScope, 'direct_predicate')?.inferredType, 'User');
		assert.strictEqual(findSymbol(table.rootScope, 'self_predicate')?.inferredType, 'User');
		assert.strictEqual(findSymbol(table.rootScope, 'direct_bang')?.inferredType, 'Record');
		assert.strictEqual(findSymbol(table.rootScope, 'self_bang')?.inferredType, 'Record');
		assert.strictEqual(findSymbol(table.rootScope, 'plain')?.inferredType, 'Session');
		assert.strictEqual(findSymbol(table.rootScope, 'unknown')?.inferredType, undefined);
	});

	test('does not register receiver-qualified setter calls as assignments', () => {
		const source = [
			'local_name = "local"',
			'@instance_name = "instance"',
			'@@class_name = "class"',
			'CONSTANT_NAME = "constant"',
			'record.name = "setter"',
			'self.name = "self setter"',
			'record&.name = "safe setter"',
			'def name',
			'end'
		].join('\n');
		const table = analyzeRubySource('setters.rb', source);

		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'local_name')?.kind, 'lvar');
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === '@instance_name')?.kind, 'ivar');
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === '@@class_name')?.kind, 'cvar');
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'CONSTANT_NAME')?.kind, 'constant');
		assert.strictEqual(table.rootScope.symbols.filter(symbol => symbol.name === 'name').length, 1);
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'name')?.kind, 'method');
	});

	test('resolves documented returns within their owning scope', () => {
		const source = [
			'class A',
			'  before = value',
			'  # @return [AValue]',
			'  def value',
			'  end',
			'  def build',
			'    inside_method = value',
			'  end',
			'end',
			'class B',
			'  before = value',
			'  # @return [BValue]',
			'  def value',
			'  end',
			'end',
			'global = value',
			'# @return [GlobalValue]',
			'def value',
			'end'
		].join('\n');
		const table = analyzeRubySource('scoped-returns.rb', source);
		const classA = child(table.rootScope, 'class', 'A');
		const classB = child(table.rootScope, 'class', 'B');
		const build = child(classA, 'method', 'build');

		assert.strictEqual(classA.symbols.find(symbol => symbol.name === 'before')?.inferredType, 'AValue');
		assert.strictEqual(build.symbols.find(symbol => symbol.name === 'inside_method')?.inferredType, 'AValue');
		assert.strictEqual(classB.symbols.find(symbol => symbol.name === 'before')?.inferredType, 'BValue');
		assert.strictEqual(table.rootScope.symbols.find(symbol => symbol.name === 'global')?.inferredType, 'GlobalValue');
	});

	test('handles empty source, stale comments, duplicate lines, and line offsets', () => {
		const table = analyzeRubySource('edge.rb', '# stale\n\nVALUE = 1; VALUE = 2', 4);
		const empty = analyzeRubySource('empty.rb', '');

		assert.strictEqual(empty.rootScope.startLine, 1);
		assert.strictEqual(empty.rootScope.endLine, 1);
		assert.deepStrictEqual(empty.rootScope.symbols, []);
		assert.deepStrictEqual(table.rootScope.symbols.map(symbol => symbol.name), ['VALUE']);
		assert.strictEqual(table.rootScope.symbols[0].line, 7);
		assert.strictEqual(table.rootScope.symbols[0].rawComment, undefined);
		assert.strictEqual(table.rootScope.endLine, 7);
	});

	test('indexes supported Ruby script types and ignores missing types', () => {
		const table = analyzeHtmlRubySource('scripts.html', [
			'<script>def ignored_without_type; end</script>',
			'<script type=text/picoruby>def ignored_other_type; end</script>',
			'<script type="TEXT/RUBY">',
			'module Embedded',
			'end',
			'</script>'
		].join('\n'));

		assert.strictEqual(table.rootScope.startLine, 1);
		assert.strictEqual(table.rootScope.endLine, 6);
		assert.deepStrictEqual(table.rootScope.children.map(scope => scope.name), ['ignored_other_type', 'Embedded']);
	});

	test('ignores script-looking text outside executable Ruby scripts', () => {
		const table = analyzeHtmlRubySource('contexts.html', [
			'<!-- <script type="text/ruby">class Commented; end</script> -->',
			'<textarea><script type="text/ruby">class Textarea; end</script></textarea>',
			'<style><script type="text/ruby">class Styled; end</script></style>',
			'<div data-template="<script type=&quot;text/ruby&quot;>class Attribute; end</script>">template</div>',
			'<script data-type="text/ruby">class DataType; end</script>',
			'<script type="text/ruby-extra">class Prefix; end</script>',
			'<script type="text/picoruby">class Executable; end</script>',
			'<plaintext><script type="text/ruby">class Plaintext; end</script>'
		].join('\n'));

		assert.deepStrictEqual(table.rootScope.children.map(scope => scope.name), ['Executable']);
		assert.strictEqual(findSymbol(table.rootScope, 'DataType'), undefined);
	});

	test('preserves embedded Ruby columns in the surrounding HTML', () => {
		const source = [
			'<div><script data-example="class Inline" type="text/ruby">  class Inline < Base',
			'  def call(argument)',
			'  end',
			'end</script></div>'
		].join('\n');
		const table = analyzeHtmlRubySource('inline.html', source);
		const inline = table.rootScope.symbols.find(symbol => symbol.name === 'Inline');
		const inlineScope = child(table.rootScope, 'class', 'Inline');
		const call = inlineScope.symbols.find(symbol => symbol.name === 'call');
		const param = child(inlineScope, 'method', 'call').symbols.find(symbol => symbol.name === 'argument');

		assert.strictEqual(inline?.line, 1);
		assert.strictEqual(inline?.column, source.lastIndexOf('class Inline') + 'class '.length);
		assert.strictEqual(call?.line, 2);
		assert.strictEqual(call?.column, 6);
		assert.strictEqual(param?.line, 2);
		assert.strictEqual(param?.column, 11);
	});
});
