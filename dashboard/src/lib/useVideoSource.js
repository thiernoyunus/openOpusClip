import { useEffect, useState } from 'react';
import { getApiUrl } from '../config';

// The video someone picked: a link or local files. Draw it with VideoSourcePicker.
// `source` is what submitJob takes (the first file), or null when nothing is picked.
export function useVideoSource(startMode = 'url') {
  const [mode, setMode] = useState(startMode); // 'url' | 'file'
  const [url, setUrl] = useState('');
  const [files, setFiles] = useState([]);
  const [urlEnabled, setUrlEnabled] = useState(true);

  useEffect(() => {
    fetch(getApiUrl('/api/config'))
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => {
        if (cfg?.youtubeUrlEnabled === false) {
          setUrlEnabled(false);
          setMode('file');
        }
      })
      .catch(() => {});
  }, []);

  let source = null;
  if (mode === 'url' && url.trim()) source = { type: 'url', payload: url };
  if (mode === 'file' && files.length > 0) source = { type: 'file', payload: files[0] };

  return { mode, setMode, url, setUrl, files, setFiles, urlEnabled, source };
}
