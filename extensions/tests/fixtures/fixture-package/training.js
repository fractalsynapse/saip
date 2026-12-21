export default function register(context) {
  context.add('strategy', 'fixture_strategy', { name: 'fixture_strategy' })
  context.add('benchmark-provider', 'fixture-benchmark', { name: 'fixture-benchmark' })
}
