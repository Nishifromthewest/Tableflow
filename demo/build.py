"""Build a single-file demo of TableFlow (no server): python3 demo/build.py -> demo/tableflow-demo.html"""
import json, re, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
app = root / 'app'
read = lambda p: (app / p).read_text(encoding='utf-8')

def as_namespace(src, name):
    exported = re.findall(r'^export (?:const|function|class|let) (\w+)', src, re.M)
    exported += [n.strip() for grp in re.findall(r'^export \{([^}]*)\};?', src, re.M) for n in grp.split(',')]
    body = re.sub(r'^export \{[^}]*\};?\s*$', '', src, flags=re.M)
    body = re.sub(r'^export ', '', body, flags=re.M)
    body = re.sub(r'^import .*$', '', body, flags=re.M)
    return f"const {name} = (() => {{\n{body}\nreturn {{ {', '.join(dict.fromkeys(exported))} }};\n}})();\n"

core = as_namespace(read('core.js'), 'C')
store = as_namespace(read('store.js'), '__store')
appjs = re.sub(r'^import .*$', '', read('app.js'), flags=re.M)
appjs = appjs.replace("if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});", '')
seed = (root / 'demo' / 'seed.js').read_text(encoding='utf-8')
# Optional: a restaurant's own stock list (kept out of the repo), e.g. TF_DEMO_STOCK=.../nani-stock.json
import os
stock_file = os.environ.get('TF_DEMO_STOCK')
if stock_file:
    seed = 'globalThis.TF_STOCK = ' + json.dumps(json.loads(pathlib.Path(stock_file).read_text(encoding='utf-8')), ensure_ascii=False) + ';\n' + seed
config = json.loads(read('data/config.json'))
config['location']['name'] = 'Demo Izakaya'
# The demo runs on NANI's real public menu (190 dishes and drinks, with their choices).
config['menu'] = {k: v for k, v in json.loads((root / 'demo' / 'menu-nani.json').read_text(encoding='utf-8')).items() if not k.startswith('_')}

html = read('index.html')
html = html.replace('<link rel="manifest" href="manifest.webmanifest">\n', '').replace('<link rel="icon" href="icon.svg" type="image/svg+xml">\n', '')
html = html.replace('<link rel="stylesheet" href="styles.css">', '<style>\n' + read('styles.css') + '\n</style>')
html = html.replace('<title>Noren OS</title>', '<title>Noren OS demo</title>')
script = ('<script>\nglobalThis.TF_DEMO = true;\nglobalThis.TF_CONFIG = ' + json.dumps(config, ensure_ascii=False) + ';\n' + seed + '\n</script>\n'
          '<script type="module">\n{\n' + core + store + 'const { Store, LS, uid, download } = __store;\n' + appjs + '\n}\n</script>')
html = html.replace('<script type="module" src="app.js"></script>', script)
assert 'TF_DEMO' in html and 'src="app.js"' not in html
out = root / 'demo' / 'tableflow-demo.html'
out.write_text(html, encoding='utf-8')
print(out, len(html) // 1024, 'KB')
