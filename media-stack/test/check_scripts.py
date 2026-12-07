#!/usr/bin/env python3
"""Lint for scripts/*.py, run by test/stack.test.ts. Prints a JSON list of problems (empty = fine):
  - the script must parse and start with a docstring (it is the only description of what the script sets up)
  - every .env variable it reads must be in .env.example
  - nothing read from a secret variable (KEY, PASSWORD, TOKEN, HASH, SECRET) may reach print()
Usage: python3 -I check_scripts.py <.env.example> <script.py>..."""
import ast, json, os, re, sys

SECRET = re.compile(r"KEY|PASSWORD|TOKEN|HASH|SECRET")
ENV_NAMES = {"env", "environ"}


def env_key(node):
    """The variable name when `node` is env["X"], env.get("X") or os.environ["X"], else None."""
    if isinstance(node, ast.Subscript):
        base, key = node.value, node.slice
    elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get" and node.args:
        base, key = node.func.value, node.args[0]
    else:
        return None
    name = base.id if isinstance(base, ast.Name) else base.attr if isinstance(base, ast.Attribute) else None
    return key.value if name in ENV_NAMES and isinstance(key, ast.Constant) and isinstance(key.value, str) else None


def targets(node):
    """Names bound by an assignment target (plain, tuple or starred)."""
    return [n.id for n in ast.walk(node) if isinstance(n, ast.Name)]


def check(path, known):
    name, problems = os.path.basename(path), []
    try:
        tree = ast.parse(open(path).read(), path)
    except SyntaxError as e:
        return [f"{name}: does not parse (line {e.lineno})"]
    if not ast.get_docstring(tree):
        problems.append(f"{name}: no docstring saying what it sets up")
    keys = {k for n in ast.walk(tree) if (k := env_key(n))}
    problems += [f"{name}: reads {k}, which .env.example does not have" for k in sorted(keys - known)]

    # Names that hold a secret: assigned from an expression that reads a secret variable or another such name.
    secret, grew = set(), True
    def tainted(expr):
        return any((k := env_key(n)) and SECRET.search(k) or isinstance(n, ast.Name) and n.id in secret for n in ast.walk(expr))
    while grew:
        grew = False
        for n in ast.walk(tree):
            if isinstance(n, (ast.Assign, ast.AnnAssign, ast.NamedExpr)) and n.value is not None and tainted(n.value):
                for t in n.targets if isinstance(n, ast.Assign) else [n.target]:
                    new = set(targets(t)) - secret
                    secret |= new
                    grew = grew or bool(new)
    for n in ast.walk(tree):
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "print" and any(tainted(a) for a in n.args):
            problems.append(f"{name}:{n.lineno}: print() of a value read from a secret variable")
    return problems


def main():
    known = {l.split("=", 1)[0].lstrip("# ").strip() for l in open(sys.argv[1]) if re.match(r"#? ?[A-Z_]+=", l)}
    print(json.dumps([p for path in sys.argv[2:] for p in check(path, known)]))


main()
