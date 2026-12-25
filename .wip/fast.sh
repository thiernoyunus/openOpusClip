#!/bin/bash
cd /home/user/hunt/wt-export/render-service; TIMEFORMAT='wall %R user %U sys %S'; time timeout 100 node --import tsx ../../export/fast.mts "$@"
