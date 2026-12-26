import { FileVideo, Upload, X, Youtube } from 'lucide-react';

const isVideo = (file) => file.type.startsWith('video/');

// Link / upload tabs with the URL box or drop zone. `video` comes from useVideoSource.
export default function VideoSourcePicker({ video, multiple = false, prompt, hint = 'One MP4 or MOV file' }) {
  const { mode, setMode, url, setUrl, files, setFiles, urlEnabled } = video;
  const pick = (list) => setFiles(multiple ? list : list.slice(0, 1));
  const fileInput = (
    <input
      type="file"
      accept="video/*"
      multiple={multiple}
      onChange={(e) => pick(Array.from(e.target.files || []))}
      className="hidden"
    />
  );
  const handleDrop = (e) => {
    e.preventDefault();
    const dropped = Array.from(e.dataTransfer.files || []).filter(isVideo);
    if (dropped.length > 0) pick(dropped);
  };

  return (
    <>
      <div className="flex gap-5 mb-5 border-b border-edge pb-3 text-sm">
        {[['url', Youtube, 'YouTube URL'], ['file', Upload, 'Upload File']].map(([m, Icon, label]) => (m === 'file' || urlEnabled) && (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={`flex items-center gap-2 pb-2 border-b-2 -mb-[14px] transition-all ${mode === m ? 'text-fg border-fg' : 'border-transparent text-muted hover:text-fg'}`}
          >
            <Icon size={17} />
            {label}
          </button>
        ))}
      </div>

      {mode === 'url' ? (
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://www.youtube.com/watch?v=..."
          className="input-field"
          required
        />
      ) : (
        <div
          className={`border-2 border-dashed rounded-xl p-8 text-center transition-all ${files.length > 0 ? 'border-primary/50 bg-primary/5' : 'border-zinc-700 hover:border-zinc-500 bg-white/5'}`}
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
        >
          {files.length > 0 ? (
            <div className="space-y-3 text-white">
              {multiple && (
                <div className="flex items-center justify-center gap-2 text-sm text-primary">
                  <FileVideo size={18} />
                  <span className="font-medium">{files.length} video{files.length === 1 ? '' : 's'} ready</span>
                </div>
              )}
              <div className="max-h-36 overflow-y-auto custom-scrollbar space-y-2">
                {files.map((file) => (
                  <div key={`${file.name}-${file.size}-${file.lastModified}`} className="flex items-center gap-3 bg-black/30 border border-white/10 rounded-lg px-3 py-2 text-left">
                    <FileVideo size={16} className="text-primary shrink-0" />
                    <span className="ph-mask font-medium text-sm truncate flex-1">{file.name}</span>
                    <span className="text-xs text-zinc-500 shrink-0">{(file.size / 1024 / 1024).toFixed(1)} MB</span>
                    <button
                      type="button"
                      onClick={() => setFiles((current) => current.filter((f) => f !== file))}
                      className="p-1 hover:bg-white/10 rounded-full shrink-0"
                      aria-label="Remove selected video"
                    >
                      <X size={16} />
                    </button>
                  </div>
                ))}
              </div>
              <label className="inline-flex cursor-pointer text-xs text-zinc-400 hover:text-white">
                {fileInput}
                {multiple ? 'Add different videos' : 'Choose a different video'}
              </label>
            </div>
          ) : (
            <label className="cursor-pointer block">
              {fileInput}
              <Upload className="mx-auto mb-3 text-zinc-500" size={24} />
              <p className="text-zinc-400">{prompt}</p>
              <p className="text-xs text-zinc-600 mt-1">{hint}</p>
            </label>
          )}
        </div>
      )}
    </>
  );
}
