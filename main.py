# Runs in a PyScript worker (see index.pug). The page calls these through
# the worker script element's `xworker.sync` (see app.js); everything is
# JSON strings in and out, so nothing here touches the page.
from app_lib import bridge

start = bridge.start
advance = bridge.advance
finish = bridge.finish
score = bridge.score

__export__ = ['start', 'advance', 'finish', 'score']
