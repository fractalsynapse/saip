export const codeLanguages = {
  '.mjs': 'javascript', '.cjs': 'javascript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx', '.jsx': 'jsx', '.astro': 'astro', '.vue': 'vue', '.svelte': 'svelte',
  '.tf': 'hcl', '.hcl': 'hcl', '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.fish': 'fish',
  '.ps1': 'powershell', '.sql': 'sql', '.graphql': 'graphql', '.gql': 'graphql', '.proto': 'protobuf',
  '.dockerfile': 'dockerfile', '.mk': 'make', '.cmake': 'cmake', '.gradle': 'gradle',
  '.kt': 'kotlin', '.kts': 'kotlin', '.swift': 'swift', '.scala': 'scala', '.php': 'php',
  '.lua': 'lua', '.r': 'r', '.jl': 'julia', '.dart': 'dart', '.ex': 'elixir', '.exs': 'elixir',
  '.erl': 'erlang', '.hs': 'haskell', '.ml': 'ocaml', '.clj': 'clojure', '.pl': 'perl',
  '.nim': 'nim', '.zig': 'zig', '.asm': 'assembly', '.s': 'assembly', '.sol': 'solidity',
  '.c': 'c', '.cpp': 'cpp', '.h': 'c', '.hpp': 'cpp', '.css': 'css', '.scss': 'scss',
  '.less': 'less', '.txt': 'text', '.rst': 'rst', '.csv': 'csv', '.tsv': 'tsv',
}

export const specialCodeNames = new Map([
  ['dockerfile', 'dockerfile'], ['makefile', 'make'], ['cmakelists.txt', 'cmake'],
])
