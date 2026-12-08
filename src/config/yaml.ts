/**
 * A small YAML reader/writer for FluidNC's config.yaml.
 *
 * FluidNC's config is a tree of `key: value` lines nested by indentation. The document keeps every line as it
 * was read (comments, blank lines, quotes, indentation, key order and keys nobody here knows about) so that
 * saving changes only the lines that were edited. Changed values are rewritten as `key: value`; new keys are
 * inserted next to the keys written just before them (see `touch`).
 *
 * Every line whose first non-blank character is `#` is a comment, as in FluidNC. Keys are matched without
 * regard to case, as FluidNC does.
 */
export class YamlNode {
  key: string
  value: string                // the scalar value, without quotes; "" for groups
  indent: number
  children: YamlNode[] = []
  trivia: string[] = []        // comment and blank lines just before this line
  raw?: string                 // the line as read; undefined once the line has to be generated
  emptyGroup = false           // written as `key: { }`
  parent?: YamlNode

  constructor(key: string, value: string, indent: number) {
    this.key = key;
    this.value = value;
    this.indent = indent;
  }

  isGroup = () => this.children.length > 0 || this.emptyGroup;

  header(): string {
    if (this.raw != undefined) {
      return this.raw
    }
    const value = this.children.length == 0 && this.emptyGroup ? "{ }" : this.value
    return " ".repeat(this.indent) + this.key + ":" + (value == "" ? "" : " " + value)
  }

  clone(parent?: YamlNode): YamlNode {
    const n = new YamlNode(this.key, this.value, this.indent)
    n.trivia = [...this.trivia]
    n.raw = this.raw
    n.emptyGroup = this.emptyGroup
    n.parent = parent
    n.children = this.children.map(c => c.clone(n))
    return n
  }
}

export class YAML {
  private root = new YamlNode("", "", -1)
  private trailing: string[] = []
  private eol = "\n"
  private finalNewline = true
  // for each group, the child last written by setValue/ensureGroup: new keys are inserted after it
  private cursors = new Map<YamlNode, YamlNode>()

  parse(yamlString: string): YAML {
    this.eol = yamlString.includes("\r\n") ? "\r\n" : "\n"
    this.finalNewline = yamlString.endsWith("\n")
    const lines = yamlString.split(/\r?\n/)
    if (this.finalNewline) {
      lines.pop()
    }
    this.root = new YamlNode("", "", -1)
    const stack: YamlNode[] = [this.root]
    let trivia: string[] = []
    for (const line of lines) {
      const text = line.trim()
      if (text == "" || text.startsWith("#") || !text.includes(":")) {
        trivia.push(line)   // blank line, comment, or something we can't read: kept as is
        continue
      }
      const indent = line.search(/\S/)
      while (stack[stack.length - 1].indent >= indent) {
        stack.pop()
      }
      const colon = text.indexOf(":")
      const value = text.substring(colon + 1).trim()
      const node = new YamlNode(text.substring(0, colon).trim(), unquote(value), indent)
      node.raw = line
      node.trivia = trivia
      trivia = []
      if (value.match(/^\{.*}$/)) {
        node.emptyGroup = true
        node.value = ""
      }
      const parent = stack[stack.length - 1]
      node.parent = parent
      parent.children.push(node)
      if (value == "") {
        stack.push(node)   // may have children
      }
    }
    this.trailing = trivia
    return this
  }

  clone(): YAML {
    const yml = new YAML()
    yml.root = this.root.clone()
    yml.trailing = [...this.trailing]
    yml.eol = this.eol
    yml.finalNewline = this.finalNewline
    return yml
  }

  /** The value at `path` for a scalar, the node for a group, or undefined if there is nothing there. */
  get(path: string): string | YamlNode | undefined {
    const node = this.find(path)
    if (node == undefined) {
      return undefined
    }
    return node.isGroup() ? node : node.value
  }

  has = (path: string): boolean => this.find(path) != undefined;

  /** The keys of the groups directly under `path`. */
  groupKeys = (path: string): string[] => this.find(path)?.children.filter(c => c.isGroup()).map(c => c.key) ?? [];

  /**
   * Calls `settingConsumer` for every scalar and `groupConsumer` for every group, in document order.
   * Returning false from `groupConsumer` skips the group's children.
   */
  traverse(settingConsumer: (path: string, value: string) => void,
           groupConsumer: (path: string) => boolean | void) {
    const walk = (node: YamlNode, path: string) => {
      for (const child of node.children) {
        const childPath = path + "/" + child.key
        if (!child.isGroup()) {
          settingConsumer(childPath, child.value)
        } else if (groupConsumer(childPath) !== false) {
          walk(child, childPath)
        }
      }
    }
    walk(this.root, "")
  }

  /** Sets a scalar, creating it (and its parent groups) if needed. An unchanged value keeps its line as is. */
  setValue(path: string, value: string) {
    const parts = splitPath(path)
    const parent = this.ensure(parts.slice(0, -1))
    const key = parts[parts.length - 1]
    let node = findChild(parent, key)
    if (node == undefined) {
      node = this.insert(parent, new YamlNode(key, value, childIndent(parent)))
    } else if (!node.isGroup() && node.value !== value) {
      node.value = value
      node.raw = undefined
    }
    this.cursors.set(parent, node)
  }

  /** Makes sure the group at `path` exists; returns true if it had to be created. */
  ensureGroup(path: string): boolean {
    const existed = this.has(path)
    this.ensure(splitPath(path))
    return !existed
  }

  /** The next key inserted next to the one at `path` goes just before it. */
  insertBefore(path: string) {
    const node = this.find(path)
    if (node?.parent != undefined) {
      const i = node.parent.children.indexOf(node)
      if (i > 0) {
        this.cursors.set(node.parent, node.parent.children[i - 1])
      } else {
        this.cursors.delete(node.parent)
      }
    }
  }

  /** Removes everything at `path`. Comments just above a removed key are kept (moved to the next line). */
  delete(path: string) {
    const parts = splitPath(path)
    const parent = this.find(parts.slice(0, -1))
    if (parent == undefined) {
      return
    }
    let node: YamlNode | undefined
    while ((node = findChild(parent, parts[parts.length - 1])) != undefined) {
      const comments = node.trivia.filter(line => line.trim() != "")
      const next = nextNode(node)
      parent.children.splice(parent.children.indexOf(node), 1)
      if (next) {
        next.trivia.unshift(...comments)
      } else {
        this.trailing.unshift(...comments)
      }
      if (parent != this.root && parent.children.length == 0) {
        parent.emptyGroup = true
        parent.raw = undefined
      }
    }
  }

  /** Removes the group at `path` if nothing is left in it. */
  deleteIfEmpty(path: string) {
    const node = this.find(path)
    if (node != undefined && node.children.length == 0) {
      this.delete(path)
    }
  }

  serialize(): string {
    const lines: string[] = []
    const emit = (node: YamlNode) => {
      lines.push(...node.trivia, node.header())
      node.children.forEach(emit)
    }
    this.root.children.forEach(emit)
    lines.push(...this.trailing)
    return lines.join(this.eol) + (this.finalNewline && lines.length > 0 ? this.eol : "")
  }

  private find(path: string | string[]): YamlNode | undefined {
    let node: YamlNode | undefined = this.root
    for (const part of typeof path == "string" ? splitPath(path) : path) {
      node = findChild(node, part)
      if (node == undefined) {
        return undefined
      }
    }
    return node
  }

  // Finds or creates the groups along `parts`, marking each one as written.
  private ensure(parts: string[]): YamlNode {
    let node = this.root
    for (const part of parts) {
      let child = findChild(node, part)
      if (child == undefined) {
        child = new YamlNode(part, "", childIndent(node))
        child.emptyGroup = true
        child.trivia = [""]   // a blank line before each new group
        this.insert(node, child)
      }
      this.cursors.set(node, child)
      node = child
    }
    return node
  }

  // Inserts after the sibling written last, or first if none was written yet.
  private insert(parent: YamlNode, node: YamlNode): YamlNode {
    if (parent.children.length == 0 && parent != this.root && (parent.emptyGroup || parent.value != "")) {
      // `key: { }` or `key: value` becomes a group
      parent.emptyGroup = false
      parent.value = ""
      parent.raw = undefined
    }
    const cursor = this.cursors.get(parent)
    const index = cursor == undefined ? 0 : parent.children.indexOf(cursor) + 1
    parent.children.splice(index, 0, node)
    node.parent = parent
    return node
  }
}

function splitPath(path: string): string[] {
  return path.split("/").filter(p => p != "")
}

// The last child with this key (later duplicates win, as when the file is read by FluidNC).
function findChild(node: YamlNode, key: string): YamlNode | undefined {
  const k = key.toLowerCase()
  for (let i = node.children.length - 1; i >= 0; i--) {
    if (node.children[i].key.toLowerCase() == k) {
      return node.children[i]
    }
  }
  return undefined
}

function childIndent(node: YamlNode): number {
  return node.children.length > 0 ? node.children[0].indent : node.indent < 0 ? 0 : node.indent + 2
}

// The node written after `node` and its children, if any.
function nextNode(node: YamlNode): YamlNode | undefined {
  for (let n: YamlNode | undefined = node; n?.parent != undefined; n = n.parent) {
    const siblings = n.parent.children
    const i = siblings.indexOf(n)
    if (i + 1 < siblings.length) {
      return siblings[i + 1]
    }
  }
  return undefined
}

function unquote(value: string): string {
  return value.startsWith("\"") ? value.substring(1, value.length - 1) : value
}
