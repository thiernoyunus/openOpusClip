# ext.sh <code> <secs> <tag>
cd /home/user/hunt/$1; O=$(ffprobe -v error -select_streams v -show_entries stream=nb_frames -of csv=p=0 ../server/ext/src.mp4); N=$(ffprobe -v error -select_streams v -show_entries stream=nb_frames -of csv=p=0 ../server/ext/ext$2.mp4)
export PYTHONUNBUFFERED=1; TIMEFORMAT="$3 $2s: wall %R user %U sys %S"
time /home/user/venv/bin/python -u main.py -i ../server/ext/ext$2.mp4 --analyze-start $O --analyze-end $N --aspect-ratio 9:16 --analysis-out ../server/ext/$3_$2.json > ../server/ext/$3_$2.log 2>&1
