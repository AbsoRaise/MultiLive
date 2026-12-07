package capture

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"time"
)

// Leave headroom for a large keyframe while bounding memory per frame.
const maxIVFFrameSize = 4 << 20

func readIVF(reader io.Reader, onFrame func([]byte, time.Duration) error) error {
	var header [32]byte
	if err := readIVFBytes(reader, header[:]); err != nil {
		return fmt.Errorf("read IVF header: %w", err)
	}
	if string(header[:4]) != "DKIF" {
		return errors.New("invalid IVF signature")
	}
	if binary.LittleEndian.Uint16(header[4:6]) != 0 {
		return errors.New("unsupported IVF version")
	}
	if binary.LittleEndian.Uint16(header[6:8]) != uint16(len(header)) {
		return errors.New("invalid IVF header size")
	}
	if string(header[8:12]) != "VP80" {
		return errors.New("IVF codec must be VP8")
	}
	if binary.LittleEndian.Uint16(header[12:14]) == 0 || binary.LittleEndian.Uint16(header[14:16]) == 0 {
		return errors.New("invalid IVF dimensions")
	}
	rate := uint64(binary.LittleEndian.Uint32(header[16:20]))
	scale := uint64(binary.LittleEndian.Uint32(header[20:24]))
	if rate == 0 || scale == 0 {
		return errors.New("invalid IVF time base")
	}
	nominalDuration, err := ivfDuration(1, rate, scale)
	if err != nil {
		return err
	}

	frame, err := readIVFFrameHeader(reader)
	for err == nil {
		payload := make([]byte, frame.size)
		if err := readIVFBytes(reader, payload); err != nil {
			return fmt.Errorf("read IVF frame data: %w", err)
		}

		// The next timestamp determines the current frame's duration. IVF gives
		// no duration for the final frame, so that frame uses one time-base tick.
		next, nextErr := readIVFFrameHeader(reader)
		duration := nominalDuration
		if nextErr == nil {
			if next.timestamp <= frame.timestamp {
				return errors.New("IVF frame timestamps must increase")
			}
			duration, err = ivfDuration(next.timestamp-frame.timestamp, rate, scale)
			if err != nil {
				return err
			}
		} else if nextErr != io.EOF {
			return nextErr
		}
		if err := onFrame(payload, duration); err != nil {
			return err
		}
		frame, err = next, nextErr
	}
	if err == io.EOF {
		return nil
	}
	return err
}

type ivfFrameHeader struct {
	size      uint32
	timestamp uint64
}

func readIVFFrameHeader(reader io.Reader) (ivfFrameHeader, error) {
	var data [12]byte
	if _, err := io.ReadFull(reader, data[:]); err != nil {
		if err == io.EOF {
			return ivfFrameHeader{}, io.EOF
		}
		return ivfFrameHeader{}, fmt.Errorf("read IVF frame header: %w", err)
	}
	size := binary.LittleEndian.Uint32(data[:4])
	if size == 0 || size > maxIVFFrameSize {
		return ivfFrameHeader{}, fmt.Errorf("invalid IVF frame size: %d", size)
	}
	return ivfFrameHeader{size, binary.LittleEndian.Uint64(data[4:])}, nil
}

func readIVFBytes(reader io.Reader, data []byte) error {
	_, err := io.ReadFull(reader, data)
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

func ivfDuration(ticks, rate, scale uint64) (time.Duration, error) {
	high, low := bits.Mul64(ticks, scale*uint64(time.Second))
	if high >= rate {
		return 0, errors.New("IVF frame duration overflows")
	}
	nanoseconds, _ := bits.Div64(high, low, rate)
	if nanoseconds == 0 || nanoseconds > math.MaxInt64 {
		return 0, errors.New("invalid IVF frame duration")
	}
	return time.Duration(nanoseconds), nil
}
