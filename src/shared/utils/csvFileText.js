// CSV ファイルを文字列で読む。スマレジなど日本のレジ・会計ソフトの CSV は Shift_JIS(CP932) が多いので、
// UTF-8 として正しく読めなければ Shift_JIS で読み直す（file.text() だけだと文字化けする）。
export const decodeCsvBytes = (bytes) => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    // fatal: 不正な UTF-8 の並びがあれば例外にする（Shift_JIS の判定に使う）。BOM は自動で除かれる。
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(view), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('shift_jis').decode(view), encoding: 'shift_jis' };
  }
};

export const readCsvFileText = async (file) => {
  const buffer = await file.arrayBuffer();
  return decodeCsvBytes(buffer);
};

// サーバー側の取込ジョブは UTF-8 で読むので、Shift_JIS のファイルは UTF-8 に直したものを渡す。
export const toUtf8CsvFile = (file, text, encoding) => {
  if (!file || encoding === 'utf-8') return file;
  return new File([text], file.name || 'import.csv', { type: 'text/csv' });
};
