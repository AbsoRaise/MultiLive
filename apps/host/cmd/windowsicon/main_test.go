//go:build windows && amd64

package main

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func TestIconContainsAllSizes(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	for y := 64; y < 192; y++ {
		for x := 64; x < 192; x++ {
			src.SetNRGBA(x, y, color.NRGBA{R: 32, G: 90, B: 220, A: 255})
		}
	}
	frames, err := makeFrames(src)
	if err != nil {
		t.Fatal(err)
	}
	ico, group := iconDirectory(frames, false), iconDirectory(frames, true)
	if little.Uint16(ico[2:]) != 1 || little.Uint16(ico[4:]) != uint16(len(iconSizes)) || len(group) != 6+14*len(iconSizes) {
		t.Fatal("invalid icon directories")
	}
	for i, size := range iconSizes {
		entry, ref := ico[6+i*16:], group[6+i*14:]
		length, offset := int(little.Uint32(entry[8:])), int(little.Uint32(entry[12:]))
		if entry[0] != byte(size%256) || entry[1] != byte(size%256) || !bytes.Equal(entry[:12], ref[:12]) || little.Uint16(ref[12:]) != uint16(i+1) {
			t.Fatalf("invalid directory entry for %d", size)
		}
		data := ico[offset : offset+length]
		if size == 256 {
			img, err := png.Decode(bytes.NewReader(data))
			if err != nil || img.Bounds() != src.Bounds() {
				t.Fatalf("invalid 256px PNG: %v", err)
			}
		} else if little.Uint32(data) != 40 || little.Uint32(data[4:]) != uint32(size) || little.Uint32(data[8:]) != uint32(2*size) ||
			little.Uint16(data[14:]) != 32 || data[40+4*size*size] != 0xff {
			t.Fatalf("invalid DIB or transparency mask for %d", size)
		}
	}
}

func TestDownsamplePreservesColorAtTransparentEdge(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	src.SetNRGBA(0, 0, color.NRGBA{B: 255, A: 255})
	src.SetNRGBA(1, 0, color.NRGBA{R: 255})
	if got := downsample(src, 1).NRGBAAt(0, 0); got != (color.NRGBA{B: 255, A: 64}) {
		t.Fatalf("downsample = %+v", got)
	}
}
