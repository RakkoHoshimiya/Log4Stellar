#!/usr/bin/env bash
# Runs the optional native format readers in the same style of sandbox as Office preview.
set -euo pipefail
umask 077
mode=$1
case "$mode" in doc|xls|ppt|ocr-pdf) ;; *) exit 64 ;; esac
: "${LOG4STELLAR_SEARCH_OCI_IMAGE:?Configure a pinned search sandbox image}"
: "${LOG4STELLAR_SEARCH_OCI_SOCKET:?Configure the rootless OCI socket}"
[[ "$LOG4STELLAR_SEARCH_OCI_IMAGE" =~ ^sha256:[a-f0-9]{64}$ ]]
job=$(mktemp -d "${TMPDIR:-/tmp}/log4stellar-search.XXXXXXXX")
stdin="$job/input"
container="${job##*/}"
oci=(/usr/bin/docker --host "$LOG4STELLAR_SEARCH_OCI_SOCKET")
# `TERM` has to reach the EXIT trap: the caller kills the process group, and a plain
# `exit 143` left the container running and the job directory (holding up to 24 MiB of
# the user's file) on disk.
cleanup() {
	"${oci[@]}" rm -f "$container" >/dev/null 2>&1 || true
	rm -rf -- "$job"
}
trap cleanup EXIT
trap 'exit 143' TERM INT
# `head -c N+1` then a size check, so an over-long upload is detected rather than truncated.
head -c 25165825 | cat > "$stdin"
test "$(stat -c %s "$stdin")" -le 25165824
if [[ "$mode" = ocr-pdf ]]; then
	mv "$stdin" "$job/input.pdf"
else
	mv "$stdin" "$job/input.$mode"
fi
# The reader's stdout is capped *inside* the pipeline. Redirecting to a host file let a
# hostile document fill `/tmp` before `head -c` ever ran, because the redirect target was
# opened by this shell and the container's `--ulimit fsize` does not cover it.
set +o pipefail
/usr/bin/timeout --kill-after=1s 14s "${oci[@]}" run --rm --name "$container" --pull never \
	--network none --read-only --cap-drop ALL --security-opt no-new-privileges \
	--pids-limit 64 --memory 512m --cpus 1 --ulimit fsize=16777216:16777216 --ulimit core=0:0 \
	--tmpfs /tmp:rw,nosuid,nodev,noexec,size=96m \
	--mount type=bind,src=/usr,dst=/usr,readonly \
	--mount type=bind,src=/etc/fonts,dst=/etc/fonts,readonly \
	--mount type=bind,src=/etc/libreoffice,dst=/etc/libreoffice,readonly \
	--mount type=bind,src="$job",dst=/job --workdir /job \
	-e HOME=/job -e LANG=C.UTF-8 -e SAL_USE_VCLPLUGIN=svp -e OMP_THREAD_LIMIT=1 \
	--entrypoint /usr/bin/bash "$LOG4STELLAR_SEARCH_OCI_IMAGE" -euo pipefail -c '
		if [[ "$1" = ocr-pdf ]]; then
			pdftoppm -f 1 -l 3 -r 150 -scale-to 2200 -gray -png input.pdf page >&2
			shopt -s nullglob
			for page in page-*.png; do
				tesseract "$page" stdout -l eng+chi_sim --psm 3
			done
		else
			soffice -env:UserInstallation=file:///job/profile --headless --nologo --norestore \
				--convert-to pdf --outdir /job "/job/input.$1" >&2
			test -s input.pdf
			pdftotext -f 1 -l 40 -enc UTF-8 -layout input.pdf -
		fi
	' bash "$mode" | head -c 49152 > "$job/text"
producer=${PIPESTATUS[0]}
set -o pipefail
# 141 is SIGPIPE: `head` closed the pipe because the cap was reached, which is the
# truncation working as intended. Any other non-zero status is a real reader failure.
if [[ "$producer" -ne 0 && "$producer" -ne 141 ]]; then
	exit "$producer"
fi
cat "$job/text"
