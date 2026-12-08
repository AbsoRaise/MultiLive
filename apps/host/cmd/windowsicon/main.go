//go:build windows && amd64

// windowsicon generates the release ICO and embeds it in unsigned, staged EXEs.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	rtIcon      = 3
	rtGroupIcon = 14
)

var (
	kernel32    = windows.NewLazySystemDLL("kernel32.dll")
	beginUpdate = kernel32.NewProc("BeginUpdateResourceW")
	update      = kernel32.NewProc("UpdateResourceW")
	endUpdate   = kernel32.NewProc("EndUpdateResourceW")
	iconSizes   = []int{16, 20, 24, 32, 40, 48, 64, 128, 256}
	little      = binary.LittleEndian
)

type iconFrame struct {
	size int
	data []byte
}

// Average in premultiplied space so transparent PNG pixels don't introduce halos.
func downsample(src *image.NRGBA, size int) *image.NRGBA {
	out := image.NewNRGBA(image.Rect(0, 0, size, size))
	bounds := src.Bounds()
	for y := range size {
		y0 := bounds.Min.Y + y*bounds.Dy()/size
		y1 := bounds.Min.Y + (y+1)*bounds.Dy()/size
		for x := range size {
			x0 := bounds.Min.X + x*bounds.Dx()/size
			x1 := bounds.Min.X + (x+1)*bounds.Dx()/size
			var r, g, b, a uint64
			for sy := y0; sy < y1; sy++ {
				for sx := x0; sx < x1; sx++ {
					c := src.NRGBAAt(sx, sy)
					alpha := uint64(c.A)
					r += uint64(c.R) * alpha
					g += uint64(c.G) * alpha
					b += uint64(c.B) * alpha
					a += alpha
				}
			}
			if a != 0 {
				n := uint64((x1 - x0) * (y1 - y0))
				out.SetNRGBA(x, y, color.NRGBA{R: uint8((r + a/2) / a), G: uint8((g + a/2) / a), B: uint8((b + a/2) / a), A: uint8((a + n/2) / n)})
			}
		}
	}
	return out
}

// Smaller entries use 32-bit DIBs for the Windows shell and installer wizard.
func dibIcon(img *image.NRGBA) []byte {
	size := img.Bounds().Dx()
	stride := (size + 31) / 32 * 4
	maskOffset := 40 + 4*size*size
	out := make([]byte, maskOffset+stride*size)
	little.PutUint32(out, 40)
	little.PutUint32(out[4:], uint32(size))
	little.PutUint32(out[8:], uint32(2*size)) // XOR pixels followed by AND mask.
	little.PutUint16(out[12:], 1)
	little.PutUint16(out[14:], 32)
	for row := range size {
		for x := range size {
			c := img.NRGBAAt(x, size-1-row)
			p := 40 + (row*size+x)*4
			out[p], out[p+1], out[p+2], out[p+3] = c.B, c.G, c.R, c.A
			if c.A == 0 {
				out[maskOffset+row*stride+x/8] |= 0x80 >> (x % 8)
			}
		}
	}
	return out
}

func makeFrames(src image.Image) ([]iconFrame, error) {
	if src.Bounds().Dx() != src.Bounds().Dy() || src.Bounds().Dx() < 256 || src.Bounds().Dx() > 4096 {
		return nil, fmt.Errorf("图标源图必须为 256 至 4096 像素的正方形 PNG")
	}
	rgba := image.NewNRGBA(src.Bounds())
	for y := src.Bounds().Min.Y; y < src.Bounds().Max.Y; y++ {
		for x := src.Bounds().Min.X; x < src.Bounds().Max.X; x++ {
			rgba.Set(x, y, src.At(x, y))
		}
	}
	frames := make([]iconFrame, 0, len(iconSizes))
	for _, size := range iconSizes {
		img := downsample(rgba, size)
		if size == 256 {
			var buf bytes.Buffer
			if err := png.Encode(&buf, img); err != nil {
				return nil, err
			}
			frames = append(frames, iconFrame{size, buf.Bytes()})
		} else {
			frames = append(frames, iconFrame{size, dibIcon(img)})
		}
	}
	return frames, nil
}

// The group resource uses 16-bit resource IDs where ICO uses 32-bit offsets.
func iconDirectory(frames []iconFrame, group bool) []byte {
	width := 16
	if group {
		width = 14
	}
	directory := make([]byte, 6+width*len(frames))
	little.PutUint16(directory[2:], 1)
	little.PutUint16(directory[4:], uint16(len(frames)))
	offset := len(directory)
	for i, frame := range frames {
		entry := directory[6+width*i:]
		entry[0], entry[1] = byte(frame.size%256), byte(frame.size%256)
		little.PutUint16(entry[4:], 1)
		little.PutUint16(entry[6:], 32)
		little.PutUint32(entry[8:], uint32(len(frame.data)))
		if group {
			little.PutUint16(entry[12:], uint16(i+1))
		} else {
			little.PutUint32(entry[12:], uint32(offset))
			offset += len(frame.data)
		}
	}
	if !group {
		for _, frame := range frames {
			directory = append(directory, frame.data...)
		}
	}
	return directory
}

func embed(path string, frames []iconFrame) error {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	handle, _, callErr := beginUpdate.Call(uintptr(unsafe.Pointer(name)), 0)
	if handle == 0 {
		return callErr
	}
	committed := false
	defer func() {
		if !committed {
			endUpdate.Call(handle, 1)
		}
	}()
	put := func(kind, id uintptr, data []byte) error {
		ok, _, err := update.Call(handle, kind, id, 0, uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)))
		if ok == 0 {
			return err
		}
		return nil
	}
	for i, frame := range frames {
		if err := put(rtIcon, uintptr(i+1), frame.data); err != nil {
			return err
		}
	}
	if err := put(rtGroupIcon, 1, iconDirectory(frames, true)); err != nil {
		return err
	}
	committed = true // EndUpdateResource consumes the handle even when it fails.
	if ok, _, err := endUpdate.Call(handle, 0); ok == 0 {
		return err
	}
	return nil
}

func run(args []string) error {
	if len(args) < 3 {
		return fmt.Errorf("用法：windowsicon source.png output.ico target.exe [target.exe ...]")
	}
	file, err := os.Open(args[0])
	if err != nil {
		return err
	}
	defer file.Close()
	src, err := png.Decode(file)
	if err != nil {
		return err
	}
	frames, err := makeFrames(src)
	if err != nil {
		return err
	}
	if err := os.WriteFile(args[1], iconDirectory(frames, false), 0644); err != nil {
		return err
	}
	for _, path := range args[2:] {
		if err := embed(path, frames); err != nil {
			return fmt.Errorf("写入 %s 的图标资源：%w", path, err)
		}
	}
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
