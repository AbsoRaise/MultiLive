package capture

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func ivfHeader(rate, scale uint32) []byte {
	header := make([]byte, 32)
	copy(header, "DKIF")
	binary.LittleEndian.PutUint16(header[6:], 32)
	copy(header[8:], "VP80")
	binary.LittleEndian.PutUint16(header[12:], 1280)
	binary.LittleEndian.PutUint16(header[14:], 720)
	binary.LittleEndian.PutUint32(header[16:], rate)
	binary.LittleEndian.PutUint32(header[20:], scale)
	return header
}

func ivfFrame(pts uint64, data string) []byte {
	header := make([]byte, 12)
	binary.LittleEndian.PutUint32(header, uint32(len(data)))
	binary.LittleEndian.PutUint64(header[4:], pts)
	return append(header, data...)
}

func TestReadIVFFrames(t *testing.T) {
	stream := ivfHeader(30, 2)
	stream = append(stream, ivfFrame(math.MaxUint64-3, "first")...)
	stream = append(stream, ivfFrame(math.MaxUint64-2, "second")...)
	stream = append(stream, ivfFrame(math.MaxUint64, "third")...)

	var frames [][]byte
	var durations []time.Duration
	err := readIVF(iotest.OneByteReader(bytes.NewReader(stream)), func(payload []byte, duration time.Duration) error {
		frames = append(frames, payload)
		durations = append(durations, duration)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	wantFrames := [][]byte{[]byte("first"), []byte("second"), []byte("third")}
	if !reflect.DeepEqual(frames, wantFrames) {
		t.Fatalf("frames = %q, want %q", frames, wantFrames)
	}
	wantDurations := []time.Duration{time.Second / 15, 2 * time.Second / 15, time.Second / 15}
	if !reflect.DeepEqual(durations, wantDurations) {
		t.Fatalf("durations = %v, want %v", durations, wantDurations)
	}
}

func TestReadIVFMalformed(t *testing.T) {
	valid := ivfHeader(15, 1)
	badMagic := bytes.Clone(valid)
	badMagic[0] = 'X'
	badVersion := bytes.Clone(valid)
	badVersion[4] = 1
	badHeaderSize := bytes.Clone(valid)
	badHeaderSize[6] = 31
	badCodec := bytes.Clone(valid)
	badCodec[10] = '9'
	badDimensions := bytes.Clone(valid)
	binary.LittleEndian.PutUint16(badDimensions[12:], 0)

	large := make([]byte, 12)
	binary.LittleEndian.PutUint32(large, 1<<31)
	first := ivfFrame(10, "first")
	validThen := func(frame []byte) []byte {
		return bytes.Join([][]byte{valid, first, frame}, nil)
	}
	for _, tc := range []struct {
		name string
		data []byte
		want string
	}{
		{"signature", badMagic, "signature"},
		{"version", badVersion, "version"},
		{"header size", badHeaderSize, "header size"},
		{"codec", badCodec, "VP8"},
		{"dimensions", badDimensions, "dimensions"},
		{"zero rate", ivfHeader(0, 1), "time base"},
		{"zero scale", ivfHeader(15, 0), "time base"},
		{"zero frame", append(bytes.Clone(valid), ivfFrame(0, "")...), "frame size"},
		{"oversize frame", append(bytes.Clone(valid), large...), "frame size"},
		{"duplicate timestamp", validThen(ivfFrame(10, "second")), "timestamp"},
		{"backward timestamp", validThen(ivfFrame(9, "second")), "timestamp"},
		{"duration overflow", validThen(ivfFrame(math.MaxUint64, "second")), "duration"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := readIVF(bytes.NewReader(tc.data), func([]byte, time.Duration) error { return nil })
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want an error containing %q", err, tc.want)
			}
		})
	}
}

func TestReadIVFTruncated(t *testing.T) {
	header := ivfHeader(15, 1)
	frame := ivfFrame(0, "first")
	for _, data := range [][]byte{
		nil,
		header[:31],
		append(bytes.Clone(header), frame[:11]...),
		append(bytes.Clone(header), frame[:12]...),
		append(bytes.Clone(header), frame[:len(frame)-1]...),
	} {
		err := readIVF(bytes.NewReader(data), func([]byte, time.Duration) error {
			t.Fatal("truncated stream produced a frame")
			return nil
		})
		if !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Errorf("%d bytes: got %v, want unexpected EOF", len(data), err)
		}
	}
}

func TestReadIVFStopsOnCallbackError(t *testing.T) {
	stop := errors.New("stop")
	data := append(ivfHeader(15, 1), ivfFrame(0, "first")...)
	err := readIVF(bytes.NewReader(data), func([]byte, time.Duration) error { return stop })
	if !errors.Is(err, stop) {
		t.Fatalf("got %v, want %v", err, stop)
	}
}
