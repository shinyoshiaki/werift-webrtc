#!/bin/bash
L=$(mktemp -d)
npx prettier --version >/dev/null 2>&1
npm run format > $L/format.log 2>&1; echo "format=$?"
(cd packages/webrtc && npm run type > $L/type.log 2>&1; echo "webrtc-type=$?"; tail -5 $L/type.log)
(cd packages/webrtc && npm test > $L/test.log 2>&1; echo "webrtc-test=$?"; grep -E 'Test Files|Tests ' $L/test.log | tail -2; grep -E ' ×|FAIL ' $L/test.log | head -10)
