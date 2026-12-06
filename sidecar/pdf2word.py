"""PDF 轉 Word 小程式（由桌面程式呼叫）。

用法：pdf2word 輸入.pdf 輸出.docx [--pages 1-3,5]
"""
import argparse
import sys


def parse_pages(spec, total):
    """把 "1-3,5" 轉成 0 起算的頁碼清單"""
    pages = []
    for part in spec.replace("，", ",").split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            a = int(a) if a.strip() else 1
            b = int(b) if b.strip() else total
            pages.extend(range(a - 1, min(b, total)))
        else:
            pages.append(int(part) - 1)
    return [p for p in pages if 0 <= p < total]


def main():
    # Windows 主控台輸出中文不亂碼
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--pages", default="")
    args = ap.parse_args()

    from pdf2docx import Converter

    cv = Converter(args.input)
    try:
        kwargs = {}
        if args.pages:
            kwargs["pages"] = parse_pages(args.pages, len(cv.fitz_doc))
        # 一般設定：偵測表格（含無框線表格），保留圖片
        cv.convert(
            args.output,
            multi_processing=False,
            parse_lattice_table=True,
            parse_stream_table=True,
            **kwargs,
        )
    finally:
        cv.close()
    print("DONE", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # 讓桌面程式顯示錯誤原因
        print(f"ERROR: {e}", file=sys.stderr, flush=True)
        sys.exit(1)
