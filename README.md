# Lightener (Color Calibration Fork)

> **Note:** This fork of [fredck/lightener](https://github.com/fredck/lightener) with experimental color calibration features was entirely AI coded. Use at your own risk. I only really went through the effort of getting it working and may not work on your HA. If you're looking for the original Lightener integration, please visit the upstream repository.

[![GitHub Release][releases-shield]][releases]
[![hacs][hacsbadge]][hacs]

Lightener is a Home Assistant integration used to create virtual lights that can control a group of lights. It offers the added benefit of controlling the state (on/off) and brightness level of each light independently.

## Example Use Case

Suppose you have the following lights in your living room, all available as independent entities in Home Assistant:

- Main ceiling light
- LED strip around the ceiling
- Sofa lamp

You want to **control all lights at once**, such as having a single switch on the wall to turn all lights on/off. It's an easy task, simply create a simple automation for that.

Now, you want something magical: the ability to **control the brightness of the whole room at once**. You don't want all three lights to have the same brightness level (e.g., all at 30%). Instead, you want each light to gradually match the room's brightness level. For example:

- Room brightness 0% to 40%: the ceiling LEDs gradually reach 50% of their brightness.
- Room brightness from 20%: the sofa light gradually joins in.
- Room brightness 60%: the sofa light is at 100%, and the main light joins in gradually.
- Room brightness 80%: the ceiling LEDs are at 100% (sofa light remains at 100%).
- Room brightness 100%: the main light is at 100% (sofa light and LEDs still at 100%).

Here's a screencast demonstrating the above in action:

![Screencast of the example](https://github.com/fredck/lightener/blob/master/images/lightener-example.gif?raw=true "A screencast of the above in action")

Lightener makes this magic possible.

## Installation

### Using HACS (recommended)

This fork is not in the default HACS list: searching for `Lightener` there finds the [original one](https://github.com/fredck/lightener), without color calibration. Instead, add this repository:

1. In HACS, open the three dots menu and select "Custom repositories".
2. Enter `https://github.com/PilotJ357/lightener-colorcal`, with the type "Integration".
3. Search for `Lightener`, pick the one from this repository and download it.
4. Restart Home Assistant.

Both versions use the same `lightener` domain, so you can't have them installed at the same time.

Home Assistant 2025.10.1 or newer is required.

### Manual

Copy the `custom_components/lightener` directory from this repository to `config/custom_components/lightener` in your Home Assistant installation.

### Verifying a release

Each release's `lightener.zip` is built by this repository's GitHub Actions workflow and carries a signed [build attestation](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations). To check that a downloaded ZIP is exactly what the workflow built, using the [GitHub CLI](https://cli.github.com/):

```bash
gh attestation verify lightener.zip --repo PilotJ357/lightener-colorcal
```

## Creating Lightener Lights

After planning how you want your lights to work, it's time to create Lightener (virtual) lights that will control them.

To start, follow these steps in your Home Assistant installation:

1. Go to "Settings > Devices & Services" to access the "Integrations" page.
2. Click the "+ Add Integration" button.
3. Search for and select the "Lightener" integration.

This will initiate the configuration flow for a new Lightener light, which includes several steps:

1. Give a name to your Lightener light. The name should make it easy for users to understand which lights are being controlled. For example, if you want to control several lights in the living room, you can name it "Living Room".
2. Select the lights that you want to control.
3. Configure each of the selected lights.

### Light Configuration

For each light to be controlled by a Lightener light, you must specify the mapping between the brightness intensity of both the controlling and the controlled lights. This is done by providing a list where each line defines a mapping step.

For example, in the previously presented use case, the configuration would be as follows (without the parentheses):

- Main ceiling light
  - **60: 0** (At 60% room brightness, the main ceiling light is still off)
  - (100: 100 ... no need for this as it is the default for 100% room brightness)
- Ceiling LEDs
  - **80: 100** (At 80% room brightness, the LEDs will reach 100% brightness)
- Sofa lamp
  - **20: 0** (At 20% room brightness, the sofa light is still off)
  - **60: 100** (At 60% room brightness, the sofa light reaches 100% brightness)

Note that we didn't have to define `40:50` for the LEDs, as the use case exemplifies. This is because the integration will automatically calculate the proper brightness for each step of the room brightness level. Since we configured `80:100`, at 40% room brightness, the LEDs will be at 50%, just like they'll be at 25% when the room reaches 20%, and so on.

Once the configuration is confirmed, a new device becomes available, which can be used in the UI or in automations to control all the lights in the room at once.

One light to rule them all!

### Support for On/Off Lights

Lightener supports controlling so-called "On/Off Lights." These are lights that cannot be dimmed but can only be turned on and off.

The configuration of On/Off Lights is similar to dimmable lights. The difference is that if the light is set to zero, it will be off. Any other "brightness" level will simply turn the light on.

For example, if an On/Off Light is configured with "20:0, 50:30, 100:0," it will be set to off when the Lightener is in the brightness range of 0-20% or when it reaches 100%. Between 21-99%, the light will be on.

### Color Calibration

Different lights may show the same color in different ways. Lightener can correct that: it keeps reporting the color you asked for, but sends each light the one that looks like it.

The corrections come from the calibration panel, which measures them. You can also [write them by hand](#calibration-format).

#### The calibration panel

Open "Light calibration" in the sidebar **on your phone** (only administrators see it). It compares two lights with the camera, one that is right (the reference) and one that should look like it (the target), and changes the target until they match.

If the lights are **in different places**:

1. Pick both lights and open the camera. Make each room as dark as you can.
2. At the reference, put a white sheet of paper in its light, fill the picture with it, and lean the phone on something. "Read this light" takes a minute or two.
3. Walk to the target with the same sheet of paper, and do the same there. Don't leave the page or turn off the screen on the way.
4. Check the results, and save them. The reference is still good for more targets: pick the next one and walk on.

If they are **side by side**:

1. Point both lamps at the same white wall or sheet of paper, without overlapping, and make the room as dark as you can.
2. Lean the phone on something, so it doesn't move.
3. Pick the lights, open the camera and drag each ring to the light of its lamp.
4. Wait a few minutes, check the results, and save them.

Good to know:

- **It needs HTTPS.** Browsers don't give the camera to pages with an `http://` address, except for `localhost`. Use [Home Assistant Cloud or your own domain with a certificate](https://www.home-assistant.io/docs/configuration/remote/). Without it, the panel only shows what is saved.
- **Everything is measured.** Only the proportions of red, green and blue count, so the automatic exposure of the phone doesn't matter. What can't be measured, because it is overexposed, too dark or out of the range of the light, is left out with the reason, not guessed. Every row of the results opens to show its readings.
- **Lights in different places need a camera that can lock its white balance**, as the panel compares pictures of different moments. Chrome on Android and Safari on iPhone have the option, but not every phone does. The panel tests the lock at every light, and stops if it doesn't hold. With both lights in the same picture, the white balance doesn't matter either, so any phone works.
- **Use the same sheet of paper at every light.** The panel can't tell the color of the light from the color of what it falls on.
- **Kelvin can't fix a tint.** If a light is pinker or greener than the other one, its Kelvin curve can't correct it. The results say by how much.
- **Lights with different LEDs** can't match in every color. Two colors that aren't used for the curves check that at the end.
- The lights go back to how they were when it ends, even if the phone loses its connection. Lights that were off are left off, but they forget the color they had before.
- Lighteners leave these lights alone meanwhile, whatever asks for it. Pause what controls them directly, or changes any other light of the room, such as Adaptive Lighting. If one of the lights that must stay off turns on, the panel says which one.
- Whites and colors are saved separately: measuring one again keeps the other.
- Lights set up in `configuration.yaml` aren't in the panel, as it can't save to that file.

#### Calibration format

If you already know how a light deviates, use the optional "Color calibration (JSON)" field of its configuration. The panel saves the same format, and shows it to copy it:

```json
{
  "color_temp": { "2700": "2550", "6500": "6350" },
  "rgb": {
    "r": { "0": "0", "255": "242" },
    "b": { "0": "0", "128": "115", "255": "230" }
  }
}
```

Every entry means "when this value is requested: send this one to the light". Values between the entries are calculated, as with brightness. Everything is optional, so include only what you need.

- **`color_temp`**: color temperatures in Kelvin, from 1000 to 20000. Unless you define entries that reach them, 1800 and 6500 stay as they are. Beyond the first and last entries, their correction is kept.
- **`rgb`**: the red (`r`), green (`g`) and blue (`b`) channels, from 0 to 255. Unless you define them, 0 and 255 stay as they are.

In the example, when the room is set to 2700K, the light is sent 2550K. The Lightener light itself still reports 2700K.

Good to know:

- The `rgb` correction works with all kinds of color lights. For RGBW and RGBWW lights, the white channels are not corrected.
- It only changes the color, not the brightness, in lights which use hue/saturation or xy colors (most Zigbee and Hue lights). Use the brightness mapping for that.
- `color_temp` and `rgb` are independent: `rgb` is not applied when setting a color temperature.

When using `configuration.yaml`, the calibration goes next to the brightness mapping:

```yaml
light:
  - platform: lightener
    lights:
      living_room:
        friendly_name: "Living Room"
        entities:
          light.ceiling: # Brightness only
            60: 0
          light.sofa_lamp: # Brightness and color calibration
            brightness:
              20: 0
              60: 100
            color_calibration:
              color_temp:
                2700: 2550
                6500: 6350
```

### Tips

- A light doesn't have to always go to 100%. If you don't want it to exceed, for example, 80%, you can configure it with `100:80`.
- Brightness can both increase and decrease. For example, `60:100` + `100:20` will make a light be at 100% brightness when the room is at 60%, and then decrease its brightness until 20% when the room is at 100%.
- A light can be turned off at any point by setting it to zero. For example, `30:100` + `60:0` will make it go to 100% when the room is at 30% and gradually turn off until the room reaches 60% (and then back to 100% at 100% because of the following point).
- Lights will automatically have a `100:100` configuration, so if you need to change the default behavior at 100%, you can adjust it accordingly.

Have fun!

[hacs]: https://github.com/hacs/integration
[hacsbadge]: https://img.shields.io/badge/HACS-Custom-41BDF5.svg?style=for-the-badge
[releases-shield]: https://img.shields.io/github/release/PilotJ357/lightener-colorcal.svg?style=for-the-badge
[releases]: https://github.com/PilotJ357/lightener-colorcal/releases
