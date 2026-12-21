export default function register(context) {
  context.add('knowledge-source', 'fixture-source', { name: 'fixture-source' })
  context.add('document-processor', 'fixture-processor', { name: 'fixture-processor' })
}
