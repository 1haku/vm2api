// Emits one challenge to its parent gateway. Only the images go to the client.
package main

import (
	"crypto/rand"
	"encoding/json"
	"image"
	"image/color"
	"image/draw"
	"log"
	"os"

	"github.com/wenlng/go-captcha/v2/rotate"
)

// Overlapping patches give the rotating centre edges to match in the outer ring.
func background() image.Image {
	img := image.NewRGBA(image.Rect(0, 0, 256, 256))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{223, 235, 218, 255}), image.Point{}, draw.Src)
	for i := 0; i < 90; i++ {
		var b [7]byte
		if _, err := rand.Read(b[:]); err != nil {
			log.Fatal(err)
		}
		x, y := int(b[0])-20, int(b[1])-20
		rect := image.Rect(x, y, x+10+int(b[2])%75, y+8+int(b[3])%50)
		draw.Draw(img, rect, image.NewUniform(color.RGBA{b[4], b[5], b[6], 255}), image.Point{}, draw.Src)
	}
	return img
}

func main() {
	builder := rotate.NewBuilder(rotate.WithImageSquareSize(220), rotate.WithRangeThumbImageSquareSize([]int{130}))
	builder.SetResources(rotate.WithImages([]image.Image{background()}))
	challenge, err := builder.Make().Generate()
	if err != nil {
		log.Fatal(err)
	}
	master, err := challenge.GetMasterImage().ToBase64()
	if err != nil {
		log.Fatal(err)
	}
	thumb, err := challenge.GetThumbImage().ToBase64()
	if err != nil {
		log.Fatal(err)
	}
	err = json.NewEncoder(os.Stdout).Encode(map[string]any{"master": master, "thumb": thumb, "angle": challenge.GetData().Angle})
	if err != nil {
		log.Fatal(err)
	}
}
