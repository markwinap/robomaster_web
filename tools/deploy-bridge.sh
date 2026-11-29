#!/bin/sh
# Deploy + start the DUML bus bridge on a RoboMaster S1 (root SSH required).
# usage: tools/deploy-bridge.sh <robot-ip>
set -e
ROBOT=${1:?robot ip required}
SSH="ssh -o StrictHostKeyChecking=no root@$ROBOT"
cat "$(dirname "$0")/duml_bus_bridge.py" | $SSH "cat > /data/local/tmp/duml_bus_bridge.py"
$SSH "pkill -f duml_bus_bridge.py 2>/dev/null; sleep 0.5;
/data/rmtools/shim/python /data/local/tmp/duml_bus_bridge.py --daemon
sleep 1; cat /data/local/tmp/bridge.log"
