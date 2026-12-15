/**
 * Electron main process — boots the window + tray, owns the Lifecycle service,
 * and exposes start/stop/config over IPC. The heavy lifting (spawn, probe,
 * kill-tree) lives in `src/main/service/*` and is shared with the headless CLI.
 */

import { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync } from 'node:fs'
import { loadConfig, isConfigured, DEFAULT_CONFIG, type LauncherConfig } from './service/config.ts'
import { createLogger, type Logger } from './service/log.ts'
import { Lifecycle } from './service/lifecycle.ts'
import { detectEnv } from './service/detectEnv.ts'
import { createShortcut, desktopShortcutPath } from './service/shortcut.ts'
import { readDshVersion } from './service/versions.ts'
import { translate, isLocale } from '@shared/i18n/index.ts'
import type { LifecycleState, StateSummary, VersionInfo } from '@shared/types/ipc/index.ts'

/**
 * Tray icon (32×32 PNG) — rendered from the full-colour favicon (rounded
 * gradient background + whale), so it stays visible on a dark Windows taskbar.
 * Embedded as a data URL so the bundle needs no external resource and stays
 * relocatable. Regenerate via `scripts/generate-icons.ps1`.
 */
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAPKSURBVFhHxZdZSFRRHMb/RIu2oA+RvbQQZL0UPZT4oBZUFFS0SpZEvZZG0kMrVBAVFfjS/uC0YisTLQzSMtmiRTS0yFiiU2aNs+hszuK02Inv5DmduXPvWJDNwyfee+bO7/uvM0NENICIBhJR5ntnsPKTN/rEE/gW94Z6mFCHRp1difKFE+WP6MvVGa1rcwdPE1EWEQ0lokGEPw1Nn0tcga9BT/C7hP5ruFAg2sP84W9xIhpJRMNhIPN/woWkiVZ3uOp/w6FgrIe1d3Y9oM8d3Q3pgEP+yNcQ9VfD9QUXov6AP6y3/RE8FPvx20AquNMbZTctVvbS7uDg2job27pjF5uel89G5YzGeEn4K7uD33P7on3CpQEj+GWzhS1dsZINychgRKSrfQcrE6I/etLE70/Mncyev7QnwN+8dbD15ZsknBswgh858euN+lJB4Uz2wemTBi5cMsszZKLpg5NDC4pmsqysbLZw0RJjA38LFxo7bjxPPaJtbfclnGVosnfgUKWEd3UrBgS8sdmZMuVGgonXjb9MoD+059CcufOZxx+TcGlAbbhNm7cmPfinggnUHfVeXrxS3kcWStesS4JzAyocQvOgVlu27+JasGhxEiiVADt+ysRWr1nLr3NyRkuwFp5kACOGh1aVrk2Y83cOJ+92GNMCUa5bNVaZ9txJk7nE+ZSp0wzhYdWAWC7iIe1yETOOM60JZAndfu2GhX10+bjQ7ThD6o3g0oC63URU6nJRhfvLlPpCSPvjZzZee4zchvIKDt22czcvhxGcG9CuV/QA3vT8RXMSHEKXY8uJ16Est2usPGrMOsxABUWzWJvLnxKeZAAAUcvZc+fpwoUePbWxGXn5PPWIHhMA3aut58L/6IUXrxoN4ZG4YkBAUGeR2qvXLbpwdb1Wna2WEQMMKPrk/sN6Vlg0i2eo+opZFy4NaCNF9DCAVYoJUMHHTpmY2x/l8Lu1dfx1qLmp14gwL8A4w3VLa3sSnBvQwkUWAMeD+MQTGw5CdJht1B2pB1hA9LR95252+ly1NKDCDQ1Ad6x1ciUjmqoz1TxydcOJvY56a8FCKINe5FD0SwoDiBZQkQk9oe6qAcy8aDiAVQN6cEMDas3x6YbZ1sJTGQBQNWAE1zVg1O34MoGOx3JZXlzC4SgBgCuKSzhoz979Mt1l5RX8XtnGCkN4kgEjuPZrVKrdrjdqRvAYDHgD8eZ0wSPd3+Pk7Ahb0gGHAqGYHT/NstMB5+knGgMDw1o+ug+nAT6BiEbBwGAiGoELjz9m6294KBxv6Y0c8BE/AaVQfDrAePqnAAAAAElFTkSuQmCC'

/**
 * Window icon (256×256 PNG) — the full-colour favicon, used for the title bar /
 * taskbar. Embedded as a data URL so the bundle stays relocatable; the packaged
 * .exe uses `build/icon.ico` instead. Regenerate via `scripts/generate-icons.ps1`.
 */
const WINDOW_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAYAAABccqhmAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAACpxSURBVHhe7d1ZsGVXfd/xU8Y28ggeWuKJ5MXED4nLD9jlqghwFaKccqDsMlZhgynGRGKoQgwV4RAkRJkOBGjLJGlbthECOw2OsYhw1AhsdSSbFlKslhDQrYluiZZ6VN/b6nmQnZv6nb7rat/vHs7ae6/1O+PDp6CkO7Ru3+//7L322vsMBoPB9xU8Z9X3r/qBVT+46rmDweCiVT80GAx+eNWPDAaDHx0MBj+26scHg8HzBoPB81f9xGAw+MlVP7XqpweDwYaCi3d998DHdz9x9At7D57cXnTo6X9cqXL42D+N1VNjduT4eC2dGK/lk5Pt4PKZew8cObU92PfUia2PPHbw4/pdLwi//+pB1EZoRd2EhtSTugqNqTd1J2pQPYY21WloNjQcmg6Ni5pvHb++UYg/hB/irwu/FP0DD+79T48fOL714NHzZxl2DMboxhjdGKMbY3RjbNNKQ+Kh7+77vYphEJoJgyAMg7pBEIZAGATqNQyCpiEwMv7whZpe9ZvCD5Ntg17h9x85t5cxt8UY3RijG2N0Y4xujGhWHDl2/tDjB47eVBgGPCqoOyKoOxqIGQKt42961Wf4w4n2xFOn72XEXTFGN8boxhjdGKMbo5lVh4+efbTmqKA4CMIQ4CCoOyWoGgKN8fN8v+5Vn+EP4286f++CMboxRjfG6MYY3RjJPCgMguJRQd0giBkCYRCE5pPHv0Hn9oy3L8boxhjdGKMbY3RjGPPmwPKp7T2GQPGUgEOgV/zrwt+z79jnGW4KjNGNMboxRjfG6MYY5s3RU8/SlYQRgyB2CITmW8Vf+ap/9/0P//uuq/mjMEY3xujGGN0YoxtjmDfF+It2PbL3gw1DIBwNxAyBqAW/uvg3PPL4kRsYbSqM0Y0xujFGN8boxhjmDaOnJw8f+1LhaKBuCKjdpjWBTvFnO9cPGKMbY3RjjG6M0Y0xzBvGXufQ8pl7cUoQOwRC8+sO/aPj37907hFGmwpjdGOMbozRjTG6MYZ5w8hHWTp+/lDFugCHAE8HwhBoH/+Bo+efZrSpMEY3xujGGN0YoxtjmDeMO9byiWfODgaDSxqGQNXCoLqvjV9ToxQ/g02JMboxRjfG6MYY3RjDvGHUXXQYAusGAC/1LV75TRijG2N0YwzzhiF3VXEk0HSJcDgA+OrP+Ier/Ytz/nwYoxtjdGMM84YR91WxJhCGQNWiYOnQn5t8Nnzv0MnbGW0qjNGNMboxRjfG6MYY5g3jTeXQ0TPfqbhEWLUoWDr0D+f9w00+i+v8+TBGN8boxhjmDaNNrbBrkOsBxVOB2kP/4Q4/RpsKY3RjjG6M0Y0xujGGecNYc3loz9qzBupOBeoP/Rfbe/NgjG6M0Y0xzBtGmlthUZCnAsMBUHnon2uXH2N0Y4xujNGNMboxhnnDOB0K6wFVpwKlV/9s1/sZoxtjdGOMbozRjTHMG4bpVHNpUN2XXv2z7PFnjG6M0Y0xujFGN8Ywbxik2+GnS1cFwlFA/ld/xujGGN0YoxtjdGMM84Yxuj19+oLVowAuCK5/9X/yqTPfZsB9MEY3xujGGN0YoxtjmDeM0S3EL8sn120QCkcB+V79GaMbY3RjjG6M0Y0xzBvG6FaMP/ju99belyAcBTy78p/y1Z8xujFGN8boxhjdGMO8YYxuDD84enJ4r0DxKODZ6/6MuCvG6MYY3RijG2N0YwzzhjG6MXrCvoALh/+PfO+pP2DIXTBGN8boxhjdGKMbY5g3jNGNsVc5uHRyW+E04MKr//7lc4cYc1uM0Y0xujFGN8boxhjmDWN0Y+hNCkcBaRb/GKMbY3RjjG6M0Y0xzBvG6MbAR1k3APSefQy6DcboxhjdGKMbY3RjDPOGMbox7hhPHDr6hdXTgH5v4cUY3RijG2N0Y4xujGHeMEY3hh3ryPFze9cGQNe7/hijG2N0Y4xujNGNMcwbxujGqNtaPQ0YXMywYzBGN8boxhjdGKMbY5g3jNGNMXfReQAwRjfG6MYY3RijG2OYN4zRjSF3NRgMXjBoe/2fMboxRjfG6MYY3RjDvGGMboy4j/16a7E2t/4yRjfG6MYY3RijG2OYN4zRjQH3NbxFOPYKAGN0Y4xujNGNMboxhnnDGN0YbwrDKwH7jpx9lLETY3RjjG6M0Y0xujGGecMY3RhuKsMbg/YfObeXwS/ifxZjdGOMboxh3jBGN0abWuMAYIxujNGNMboxRjfGMG8YoxtjzWHA6BfxX8AY3RijG2OYN4zRjaHmUjkAGKMbY3RjjG6M0Y0xzBvG6MZIcyoNAMboxhjdGKMbY3RjDPOGMbox0NzWDQDG6MYY3RijG2N0YwzzhjG6MU6HtQHAGN0YoxtjdGOMboxh3jBGN4bpMhwAjNGNMboxRjfG6MYY5g1jdGOUTgPG6MYY3RijG2N0YwzzhjG6MUi3sQ4AxujGGN0YoxtjmDeM0Y0xuh07/f/GNwAYoxtjdGOMboxh3jBGN8bopvjHNgAYoxtjdGOMboxh3jBGN8boFuIfywBgjG6M0Y0xujGGSffQ7n0rV//Ha1auuW7j8P/z37fFGN0Yo1sxfvsAYIxujNGNMboxhkl34MiplZ950c/qyTVDL/7FXyp9TBuM0Y0xujF+6wBgjG6M0Y0xujGGaXDVe69eiz/4s8/fXPq4GIzRjTG6MXzrAGCMbozRjTG6MYZpoFf/5z3v+aUBcOlLXlb62FEYoxtjdGP01gHAGN0YoxtjdCuG8Ni+peErqM6p5bW/84ZhUPSmt16x8pGPbVr55s7dpZhc9P0Zf6D/Dn58HcboxhjdGDxlHQCM0Y0xujFGNwX83/7oxmHQxXPpNjQk9GrMsHJ74T/756U/S6D/Jn58FcboxhjdGHuVbAOAMboxRjfG6HL/zt0rH/noppV/9XM/Xwqnq7e9412luHLSUQr/DEUaSvwcYoxujNGNodfJMgAYoxtjdGOUueWIPrj4khesfPkr20qB5aTA+eco0tpA01EJY3RjjG6MvEnyAcAY3RijG+PM6U8+s2Xl5a/4lVIgqWidoCm0XJoO/4M/vWlL6fOEMboxRjcGPkrSAcAY3RijGwPNQa/2V73n6uErM6NIRa+w7lf9QOsW/PNU0ZoGhxNjdGOMbow7RrIBwBjdGGNOt92+feW//uGNK//hd69Z+dcvedmaF75w9CtXoMiKn6uoP3H95pUvb922sufJpXXR371j58oHr9uY5RCf9Oe6864dpTBdmlb/SfsEwucxRjfG6MawYyUZAIzRjYGm9I17d6584vc3r/zqK3+t80p6F2FAtBkqKYzrlT/QgiP/TE0+ef3mUoxujNGNUbfRewAwRjcG29fuJ5ZWPrfl5pU3vuUKe3zjpsuFDNKt7ZrGcy+6aOXaD28sRenCGN0YdFu9BgBjdGO8feiVXtFX7T6bBwqpzQabXLqubWhwPLBrdynQnBhjV996cPfKL/ziLw3/O9781itWvndgqfQxVRhzF50HAGN0Y8Bd7Dt8angu/+JfuPDDn2cx19Zz06Ie/1xtve2d71p5eM++UqypMcau/v7uHaWrHhoG/DhiyF11GgCM0Y0hd/F7H93U+dVmFv3ll7aWgnSLvQIwio5mNAge379UCjcFxtiV4q874vzft20rfXzAiPtoPQAYoxtDbkvn9/N2bh9j3It/kmoABIpr48c2lQLugzF21RS//Of/sqn0OcKA+2o1ABijG2NuQ5fuFof69WZxAAS6evPXt20rxdwWY+xqVPzy/g9cU/o8xptC9ABgjG4Muo0Pfmhj6Qe8sF7sDTY55RoAgXY2MupYjLGrmPhl06c2r/s8hptK1ABgjG4MOpZW9hev+nG0is4g3XIPAOkyBBhxV7pcedFFF5X+TFW+eMvWtc9jtCmNHACM0Y1Rx9IinxaD+INdqKafVYpn7vWh788/Vw5thgAj7kILeuEyX6z/e//O4ecy2NQaBwBjdGPUMXRp77df13w32UK1SbgUyD9TLv/9hhtLsRNDjqFwFby8+31Xly7xxTq4fKoUaw61A4AxujHsGNrFp+2z/GEuxKu7y84l5vw4BV0CbrpMyLBFG3T+x1/cPNys0zXsGJdc8oJSqLlUDgDG6MawY9z3nd3WvfqzSqcCX9u2vRSmi/PvUFufGX5V/FqQa3sI38elL/3lUqi5lAYAY3Rj2DHu+HrcyupCHA0B3ZXHOB3+7at+rfTnyenvvrGjNn4txDnuwKS3v/OqUqi5rBsAjNGNYcfQK/9iR18eujLgvD9AAVY9CjwnfT/Gr/P4S186vlNJnWYw1FzWBgBjdGPYMXY9um+xqy8zDVfHNuEQ4Z9/ofl5gKnpFb4Yv171x300+e0H95RCzWU4ABijG8OOoQW/fzmGw7N5pVdKPoEnleIhuF59+b1zC3ffbb7hxtK/c9PwYaQ5DRijG8OOoUt9iw0+fnprrtSnBFyAk5wr7FU+/dktw0t2/Ofj8LrXv7EUaU5jHQAMO9aVb2/31JiFdBTnPfftLIXcBcMPdCcfv29O4z7kL3Ke/x8/M8YBwKhj6f59/tAWvFI8NJTRF+nGHX7PeaBtwoeWT5dCzUHxj20AMOpY2tu/2N47GfT30PUGIgZPB5eq3xdw1r368t8qhZpDiH8sA4BRx9Kin3OTyEIc7atn4E0Yex33acAkcBz+F+O3DwBG3cZif//kih0CjLyJHus1T0d7uhzJWFNj/NYBwKDbuOXW+TwnnCajhgADj+HeFThOegIQg02J4VsHAINuQ5f8Fof+06FuCDDsWNqmy+8xi3TzT87FP0ZvHQAMui29+w5/YAuTi0OAUbc16o1CZ8Hvf2pzKdpUGDxlHQCMuS3t85+n88BZEYYAY+5CawGzfEUg57k/Y6+SbQAw5i5eflm7d4lZmBxtnrozip7sy68/K75+932lcFNg6HWyDACG3IUe380f1sJ0STUEtC/g0hl80Euu234ZeZPkA4Ahd7W40Wc2pHouv04FZum2bz30I8fCHwMfJekAYMRdLV79Z0vM8/dizMoWYd1PsffAcinevhh3jGQDgBH3sXiu3+z59E1bSkF3oUdr82tPEy1o/sP9u0rx9sWwYyUZAAy4Dz3eiz+0hemnqzlf/F9bS0F3obUFfv1poPhzLPox6jZ6DwAG3NevvnJ+dn/Nm3keAjrsn6RX/iQDgPH2tXj1n316FeSDOLvS9ll+/Umka/2PPLa/FG9fjLmLzgOA8abwrvdMxlNZFvJKMQTCM/z0BhyTvFFIT/iZlAW/Kp0GAMNNZfGAz/mhQ+IHdu0uhR2Dz+3/1oO7rc/tj6H9/X91y9ZSuCkw4j5aDwBGm8rijr/502UIMP5Ab6V12SsmY+dorld9YcB9tRoAjDalN77litIPcmH2tRkCjJ40BMZ5OqDNPbfetq0UbSqMN4XoAcBgU9Itv7O0y2uhnZg1AcZex/1EYdGjvHKGLww3lagBwGBT+4ubt5Z+qAvzRZcI9aYgDL9N/OI4AtDDO/Vqr9t4c6zuE6NNaeQAYKw5XLl4zPfCKt47wMCb6IoAv14KWmDUjTt645AcG3maMNjUGgcAQ81lcePPQlF4114GPkrKN/d40b/42eyH9aMw1hxqBwAjzUVP++UPf2FBK/rhLbtipTz/z/2MvlEYai6VA4CR5pTizj/dPCRXvefq4SPE/uzzN698eeu2IT27Xv8seNNbrli8rdiU0Kvw39yxvRR6ldTvKTjOV39GmlNpADDQ3Lo8808bhj5x/eaV+3fuXlk68U+dfXXb9uHXWQyFyaZDe13iY/RF7/9A+9+jJjd+dkspTAcGmtu6AcA4Hdre+qt91XueXCrFnILe/VZHD297x7sWTyKeMNpZpzfOYPhB6p2AWvBjnLkxToe1AcAwXdo+9FOBMtwU+Chr+ebO3SufvH7zXD2fftLpBYCDQFuB+XF9uQcAw3QZDgBG6aL3+uMPfpS+h/1VGH6Vh3bvW/nIxzYtjgwmhAaBItWlv1df/prSv+/LOQAYpdOAUTp12QDEePti6DG+tm378FKVY9PJwni4BgCDdBvrANACHH/wo+x/6lQp4q4YdltaM9BRwaxvY9ag08DTQzgCnRalvOw2aRyLgIzR7cQ4B4ACvPId7XcApjoFYMx9zOogUPh6oKcey83tuYH28Gs4tF3LmXS5LwMyRjfFP7YBECLs8vgvXdtnzG0x4JS072AWXhkVtJ7Cy+Dr6LHdqd/Se5ynWDn3+DNGtxD/WAZAMcQuC2p/8pktpaDbYLA56Ijgmus2jvUXuK+r3nt1KfIYuqGn73+3Pl8r/drco81A/Pe56fsz2lQYo1sxfvsAYIxdDhs/eN3G0teJxVBz05WD3/jN9CvUDn2e5a/7+7seBSl4hR8u8Wk7sPsyrPYUMNwUGKMb47cOAMYo/MHH0LoBv04MxumkqwYvTrxRJbffuPw1pbDb6DIEFHrd/v/UO/2a6Ik+jLcvxujG8K0DgDEG/MHH0Csqv84oDHJcdFrQ5ahnXDQEYp/WU0Wfq+v1/LpVdPMNoyedFvQ9vYjxoQ9vLAXcB2N0Y/TWAcAYA13O4w8+hrYO82s1YYTjduddOzqtfYyTrm7ozTlFawNtnu2vV/SmIaCgtZmHsddxrAto0DDirhijG4OnrAOAMRbpch5/8DF0IxC/Vh3GNym0SKj7DfjfNk10SjPq6CBEqyFQFa0Gg7bxMvJRcq8LfPvBPaWQu2CMboy9SrYBwBip6wDQITS/VhVGN4n+8ktbp3rvQNMDPRmtQi8evmv77qg7/EbJsS6Q6goAY3Rj6HWyDADGWKXrAJBRdwMytEmmG46aDpEnnY4ERsUffPGWrcPn6W361ObSv+sq9RuDXPaKf1OKuS3G6MbImyQfAIyxTp8B0HRHIAObBjolyHlI24fO+7UhSF5e89z94poAA6WHH9tX+md96egi1RB99/veXwq6DcboxsBHSToAGGOTPgNAT/7h15vW+IsmbV1Ai5XcBqyBwI8LD/JkmE46ndDjuflna6vPAiBjdGPcMZINAMY4yoPf3Vf64cequhLAmKaVthJPyqVCbe3l4b1i58fp5iAG6RYi7PuGoV0XABmjG8OOlWQAMMZY/OHH4kIgI5p2WhychCEQns5bVPW23DHX8HNijLqRp8u6gBY1+bViMEY3Rt1G7wHAqNvgX0Abd2zfMZPxBxoCXX6JU9IQKr5jj1b8q65afPqzW0pR9qW1gpgHgjLGQK/kbdcFuuwAZIxuDLqtXgOAQbfV5xf8Ix/dVIpm1mjTUJ+fUQoaAtoRKHV/ljYbeWIofD0DcNQVA8ZIh5ZPt1oXaPsQEMboxpi76DwAGHMXfd4O/LW/84ZSMLNoEobAKF0289RR8Aq/+PXf/NYrSnsGGGOT2HWBNuf/jNGNIXfVaQAw5K7aHqIVaYWascyqSR8CKQaAAlfo/NqB7tALlxAZY4xR6wJtzv8Zoxsj7qP1AGDEfXR5IEjRY/uWSrHMqkkeAn0HQOx1fP3393lSjx7yUff48Njzf8boxoD7ajUAGHBfup7Pv4g2/vSmLaVQZpk23EzC1YGiS1/6stLheRtddvL1edsurQu8+a1Xlr5mzPk/Y3RjvClEDwDGm0KXh4IW6dZgRjKrwkr8p2/aUvo5jIv2CTDoNmLPzatocU8xM9JYemvv4lrD3gPLpY8pYoxuDDeVqAHAcFP5nx0eC16kV0Nto2Uss4bX4q/98MbSz8JJ4fS59Hdh117/JyXptKHNwh397R13Da82jHoCEGN0Y7QpjRwAjDalu3e0f2MQmvXTAMYfpH4AZyw+squt2PP9WCnWBZoeAc4Y3Rhsao0DgMHmwL/Qtmb5NIDRF2mPftW+/JyaHtkVo8v5fqw+6wJ1GKMbY82hdgAw1Fz6vhrM6mkAg6+iR3FX7czLQffeM+g2HKctWhcYdS4fizG6MdRcKgcAI83pt1/3htJfZFuzdhrA0JvoNl3+PFLSKzbfjLON3E/vIZ2i/MP9u0pBt8EY3RhpTqUBwEBz63slQHSfOiOaVgw8RtUNOin0Pd93PL+vShhaDDsGY3RjoLmtGwCM00E39fAvsC2dBszCpiCG3Ubq9YC+5/uuJ/g2ef8Hri0F3oQxujFOh7UBwDCdUmxu0X30DGqaMOi2tB6QKri+5/t9n9Wny4xamf/63fe1fm8BeuWrfj1qXYAxujFMl+EAYJBuKV69tJjIqKYFY+5K7+bDn0sbk3C+r+AVfghT8V760l8ufVwbo9YFGKMbo3QaMEY3BZDqUVi6h55xTTpG3Jdu2+XPJcYknO8r9LpX67e/86rSx7dRty7AGN0YpNtYB0CIQA/55F9YF3r1YWCTjPGm0OXS4CSc7ytwxkk6LeCtwm0V1wUYoxtjdDt5dowDoBiCruOnWAcQ3TXH0CYRw02pzf0Cfc/3++5IDOf7jL1OinUBHWk8cXC5FKQTY3RT/GMbAIxB6h453dY0HAUw2BxGnQqkON/XnYD8um3wfD9WinWB4fe+575SmA6M0S3EP5YBwBgCreLzL6krvdkGv/6kYKi5PL5/qfZUQAumfc73//7uHb1fhfUGHHXn+7H0DH9+3TaGRx+f21IKNCfG6FaM3z4AGEPRQ7u7PyactKjIrz8JGGluen4AfzaXveJXep3v6y7AlOfhdXSrr27U4T+nVOsPDDUHxujG+K0DgDFU0dtM8S+nC60naKDw648T43TRsxPDz0WP3GLQbfQ9369biafwRN/YO/10ia/vFYiXZF4XYIxuDN86ABhDnZRbWifpKIBROulUQPe893l2f4rz/VHX4oOqV/SYIwadTmjTD79vG7nWBRijG6O3DgDG0OSe+/o/HyDQL9EkHAUwSLcQMKOOpUd09z3fj92N13ROH7tmoGHBz21Dpzd/+Mc3liLuijG6MXjKOgAYQ4wUuwKDcT8rgDG6Mea2qh7R3VbMq7fO9WNW9TWI9BQffj5VHUW09ZZ/d+XK4aOnS0G3wRjdGHuVbAOAMcRKtSkoGNfuQMboxpjbGPWI7hix5/vhsVz8/DoaSHqeH78O3fvN/usCelTYo4/vL4UdgzG6MfQ6WQYAY2hDm4LqLl91oVcN9wNDGKMbg25Dz96ve3R2rNjz/VwPBQ0RalGv77qAhtPtd95VCrwJY3Rj5E2SDwDG0MVV7+33uHDS1+P3yIUxujHoNsJbcvHn10ZTmEGKBTupGjSMUT768e6DRsJRB79uFcboxsBHSToAGENX2sjDv4Q+dFnQsUWYMbox6DZSnO/HPJdPO//6HpoX6VQjbCVmjEW3frX/8whHrQswRjfGHSPZAGAMfaXaGhxojwG/R0qM0Y1Bx0p1vh9zvV5vvtF3yNTRZp6mOOU7D+1Z+bmez6CsWxdgjG4MO1aSAcAYUtArNn/4fX3y+s2l75MCY3Rj1LH0iO6+5/sxz+avezee1OriLNKQ+M0W7xhcRadJOqKY9viTDADGkFLfh0tQjr0BjNGNUcdK8YhuvbnHqPN9naP3ffJzG/pvuvmWraXwqe+6gOhrMEY3Bt1WrwHAGFLLcRSgfQaprgowRjdGHUs38/Dn0lbM+X6K6/Fd/e4Hri1FTynWBT7zuS2lKF0YcxedBwBjyCX1UYCk2CDEGN0YdRt69efPJJYOf/X5jJ36PsEnhZj9/VoX6HMa9Ed/fGMpTAeG3FWnAcAYcspxFCC674DfKxZjdGPQbXUdAApF+wQYe1HTW3CPQ8x1fK0LaIWfnxtjHAOAEffRegAwBoccRwHS5Q1FGGNfepDnz7zowmUx/a8G0wO7dpc+LmDMXXQZALpSoCsGDL5IVwL67iPIQVcedL7O8InvGBzDPQAYcF+tBgBjcNG+gFSPDCvS1/zatu2l71eHMfb1d9+oP7rRbbz698WPZ8hdtRkACkJ7BPR5DL7oQ4a3/upLq/+jTgl0tNBmiDkHAONNIXoAMAa3a67L8wumRaCYJwgx3hRidjzq0V560Ccj7iN2ACgE7Q7U5zD4INWuPhdtQtJ9Agy/SJcSY09jXAOA4aYSNQAYwzho5T7X5SQdeje9sxDDTaX4sI4mehXWwzt1CM6Yu4gZAOF8Xx/P6IMUD+gch5hHgcWuCzgGAKNNaeQAYAzjlGtBUOouDzLalNo+YUevXuEVuY9RAyCc7+tjGX3Q5Xx50oza2ivXj/jvzD0AGGxqjQOAMUyCVG8iUkVHGMUjAQab2p9/odutz699/Rt6PeSjbgDoF13bdcPHMXrRxp/Xvf6Npc+dVjrS0aVAhi8hwm133lV7pJNzADDWHGoHAMObFKlvFyadDmhNgLHmoHN7fv9Y4Xo8445RNQD0C64NQk3xu3f1uVTtHmSMTx5cHu4r4OfmGgAMNZfKAcDoJs2Xv1L+BU5JA4Yr8Ln0venp3e+7uvXaAAeAnvdXPKJg+DLOXX0uYfcgYyx6BzY45RgAjDSn0gBgbJMq5QNEq+iX/a9v21YKNrWupwFFOoxt85z/4gDQOkTx3zF8mYRdfS56lderPaMs0vbfsC6QegAw0NzWDQBGNulSPj+wivYJ6G22GG1KB5fSnNLw/L2JBoA+Xs/4HxW/HsbJ7zXrdHo1aghsv+fCFZCUA4BxOqwNAMY1DXRnX4p4Rtn0B5tL4aa08WP970wLiiv4dXS0UDzfr4tf6ha/Zt3Oh/aUAiUNCQ0C/vMuGKbLcAAwrGmSez0geJPCWjpVijcFBZvyKTlt3/qL0S8GQNwASIVROg0Y1DTKvR4Q6ArB3/yf7aWA+wgRapGN36+P8FRexk4MnhYDIC8G6TYTA0Bid9WlcO2HN5ZC7oIx5rjExkW+NvEvBkA52JQYo9upczM0ACTXXYNV9IxBHWYz6liMUbQox++TAi/zxca/GADlaFNhjG6Kf+YGgDYJ9b2u3oYOs3U7L+MeheEHKZ7UU6e40YeRN1kMgPQYo1uIf+YGgGgrb45D6SYaOnoTToZehdEX6bZbfu2UhjfBrD5CO9ZiAKTFGN2K8c/kABANAfcvro4GdKWg6bSAwfPV37XTLub9+hYDIP0AYIxujH9mB4BoP/+4fnl1tUALhcVhwOADnZvrAZuu+EVvxMnQ64zrZzhuqQcAY3Rj+DM/AEQbhdynA6SNSlqE0/38pEVLZ/jBYgCMlnIAMEY3Rj83A0B0bj7uITBpxjkAtNeet932leP25FQDgDG6MXia6QEQDr81BJxXBybdYgCMlmIAMEY3xl5lZgcAF+C0jXcxBC5YDIDR+g4AxujG0OvM5ABg/MUhoJV6/mXPm8UAGK3PAGCMboy8ycwNAEZfRZt3cjxmfFosBsBoXQcAY3Rj4KPM1ABg6E30xJ/Uv9zTYjEARusyABijG+OOMTMDgIHH0OJg7oeKTKLFABit7QBgjG4MO9ZMDACG3Vbbx3NPu8UAGK3NAGCMboy6jakfAIy5K93nH96jb9bN0gBQgOMcAIzRjUG3NdUDgBH3pasEMW/XNe1mZQCECMc1ABijG2PuYmoHAONNadaPBmZhABRDHMcAYIxuDLmrqRwADDaHWT4amPYBwBjdA4AxujHiPqZuADDU3B7Ytdv6uDGHaR4AjNE9ABijGwPua6oGAON00r4B5yPHcprWAcAY3QOAMbox3hSmZgAwSLdw/77eVEO39/IXZppM4wBgjO4BwBjdGG4qUzEAGKMbH+IRBsGrL39N6RdnGkzbAGDwlHsAMEY3RpvSxA8AxujG8Onhx/YN36BTbyfFX6JJNU0DgLFXyTkAGKMbg01togcAY3Rj7KPosd6XTcEtx7EDQAGOcwAw9Dq5BgBjdGOsOUzsAGCMboy7DR0V6I06tWgY3kV2ksQMgBDhuAYAI2+SZQA8PN4BwFBzmcgBwBjdGHQfet8/vUWX3rRzUk4TRg2AYojjGAAMfJRZGwCMNKeJGwCM0Y0Bp/atB3cPB4IeCqrThdSB1dHwUfiKRUcnjL4q/nEMAMYdY5YGAAPNbaIGAGN0Y6wuejS4riooTD2zX159+W8NgxUeOehJwuHfFb3yVb++9vl61Pitt21b+ds77ipFXocxyu133rVy61e3JfP1e+4rfY8+8cuOb+5a2frVbb195WvPOvL06VKcuTFOh4kZAIzRjVG6MUY3xujGqN0YoxvDdJmIAcAY3RijG2N0Y4xujNGNMboxSqexDwDG6MYY3RijG2N0Y4xujNGNQbqNdQAwRjfG6MYY3RijG2N0Y4xujNHt9DgHAGN0Y4xujNGNMboxRjfG6MYY3RT/2AYAY3RjjG6M0Y0xujFGN8boxhjdQvxjGQCM0Y0xujFGN8boxhjdGKMbY3Qrxm8fAIzRjTG6MUY3xujGGN0YoxtjdGP81gHAGN0YoxtjdGOMbozRjTG6MUY3hm8dAIzRjTG6MUY3xujGGN0YoxtjdGP06wbAkWPnDzHYlBijG2N0Y4xujNGNMboxRjfG6MbgaXD42Lm9jDYVxujGGN0YoxtjdGOMbozRjTG6MfYq2QYAY3RjjG6M0Y0xujFGN8boxhjdGHqdwYEjp7Yz3r4YoxtjdGOMbozRjTG6MUY3xujGyOscP3V+72D/kVO3M+A+GKMbY3RjjG6M0Y0xujFGN8boxsibHD957tHBY08euYERd8UY3RijG2N0Y4xujNGNMboxRjcGPspTyye+MhgMBhcz5C4YoxtjdGOMbozRjTG6MUY3xujGuGMMBoMXJBkAjNGNMboxRjfG6MYY3RijG2N0Y9ixkgwAxujGGN0YoxtjdGOMbozRjTG6Meo2BoPBJRoAGw4fPfsow47BGN0YoxtjdGOMbozRjTG6MUY3Bt3GyTP/eHZtAHRZCGSMbozRjTG6MUY3xujGGN0YoxuDbuvo8TPbwwD46banAYzRjTG6MUY3xujGGN0YoxtjdGPMXaye/18cBsCGpePPnGXoVRijG2N0Y4xujNGNMboxRjfG6MaQu1p99d+gAfBT+j9PHDr2JcZOjNGNMboxRjfG6MYY3RijG2N0Y8RdDTcAFQbAT8acBjBGN8boxhjdGKMbY3RjjG6M0Y0R91E4/Ff3awNgQ92twYzRjTG6MUY3xujGGN0YoxtjdGPAfRVe/YcD4CfCaUDVUQBjdGOMbozRjTG6MUY3xujGGN0Yb1+r23/DAFD3wwGwdhpQPApgjG6M0Y0xujFGN8boxhjdGKMb4+1r9dp/8fBf3Q+ej6OASxbxL+JnjG6M0Y0xujHeFFbjL776DwfA83gUcPjps99mkE6M0Y0xujFGN8boxhjdGKMbw02h5tVf3Q9+vOIo4GJG6cIY3RijG2N0Y4xujNGNMbox3FRqXv3V/XAA8ChgwziOAhijG2N0Y4xujNGNMboxRjdGm8rJM88cWo2fr/7qfvBjk3AUwBjdGKMbY3RjjG6M0Y0xujHalAqH/nz1V/eDH10dApoG+odrRwGP7TtyA0PNgTG6MUY3xujGGN0YoxtjdGOwKeGyH1/9hwPgRwpHATwVuPjA8qntDDYlxujGGN0YoxtjdGOMbozRjcGmVNjyGw799eqvvsOrv7ofDgAeBYRTgeEQeOrYub0MNwXG6MYY3RijG2N0Y4xujNGNwaZ08vQzxxoO/dW5elf3gx8uDIFwFBBOBdbWA5ZOnD/GgPtgjG6M0Y0xujFGN8boxhjdGGxKhUt+TYf+GgDqfvBDhSFQdyow3CDEiLtijG6M0Y0xujFGN8boxhjdGGxqDfEXD/31gq/uBxfhKIBXBZIOAcboxhjdGKMbY3RjjG6M0Y2xplaIv+q8v3jor97XBkDxKKBpPaDXEGCMbozRjTG6MUY3xujGGN0Ya2oR8euFvRi/uh88t2YIFNcDSkNg+cQzZxl4E8boxhjdGKMbY3RjjG6M0Y2xplYTf3HRr3jeH+JX94MfrBkCxfWAyiEQe3WAMboxRjfG6MYY3RijG2N0Y6wpFVb7Y+IP5/0hfnW/bgAUh0BxPaBuCFx8aPnMvQx+Ef+zGKMbY3RjjG6M0Y3BprR6nZ8Lfk3x89V/OAB+oOEoIGoI7D1w9CaGv4i/HKMbY3RjjG6M0Y3BplTY4Reu89ed8zfFr+6HA6DLEFi3T4CnBIzRjTG6MUY3xujGGN0YoxuDTWX1xp7iIX/Vpb7Y+IcD4PsLA6DrEFg7GhguEJ48f4hBOjFGN8boxhjdGKMbY3RjtClgcw9f9bvGr+6HA2DUEGgaBJVDYHi58OQzZxlnbozRjTG6MUY3xujGGN0Ybgqr4eeIX90PnhMxBDofDTxx8OhNjDQXxujGGN0YoxtjdGOMbgy3r9Xz/D7hj4p/bQCMGgIxpwRNg2A4DI4cP/soo02FMboxRjfG6MYY3RijG+Pt6vip83sL0deFHxN/eOFuil/drw2ALkOgahCEIcBBsO704ODSyW2pThEYoxtjdGOMbozRjTG6MeK2nj5x5t6a6GPDr4o/NNsU/3AAfF/DECheHYhZF+Ag4BEBh8HaQNAP4ODRU9uPHD+3l4E3YYxujNGNMboxRjfG6MaYm2jTzuq78hbP6YvRF1/tR4Vf9arPQ/5R8T/n/wOVmXUSeK6W8wAAAABJRU5ErkJggg=='

// ESM main process has no `__dirname`; derive it from import.meta.url.
const __dirname = dirname(fileURLToPath(import.meta.url))

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let lifecycle: Lifecycle | null = null
let config!: LauncherConfig
let configDir!: string
let quitting = false
let currentState: LifecycleState = 'idle'

function stateSummary(): StateSummary {
  return {
    state: currentState,
    running: currentState === 'starting' || currentState === 'waiting-ready' || currentState === 'running',
    configured: isConfigured(config),
    port: config.port,
    url: config.url,
  }
}

function broadcast(channel: string, payload: unknown): void {
  mainWindow?.webContents.send(channel, payload)
}

/** Logger that writes to the terminal AND forwards to the renderer log panel. */
const logger: Logger = (() => {
  const base = createLogger()
  const forward = (line: string, stream: 'stdout' | 'stderr'): void => {
    broadcast('launcher:log', { line, stream, at: Date.now() })
  }
  return {
    debug: m => base.debug(m),
    info: m => { base.info(m); forward(m, 'stdout') },
    ok: m => { base.ok(m); forward(m, 'stdout') },
    warn: m => { base.warn(m); forward(m, 'stderr') },
    error: m => { base.error(m); forward(m, 'stderr') },
    child: stream => {
      const sink = base.child(stream)
      return line => { sink(line); forward(line, stream) }
    },
  }
})()

// ── Lifecycle wiring ────────────────────────────────────────────────────────

function handleState(state: LifecycleState): void {
  currentState = state
  broadcast('launcher:state', stateSummary())
  refreshTray()
}

function createLifecycle(): void {
  lifecycle = new Lifecycle({ config, logger, onState: handleState })
}

async function startHarness(): Promise<void> {
  if (!isConfigured(config)) {
    broadcast('launcher:state', stateSummary())
    return
  }
  await lifecycle?.start()
}

async function stopHarness(): Promise<void> {
  await lifecycle?.stop()
}

function persistConfig(data: Partial<LauncherConfig> = config): void {
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(data, null, 2))
}

const envSignature = (env: LauncherConfig['env']): string =>
  JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))

/** Fields that determine what the DSH child process actually listens on. */
const lifecycleConfigChanged = (before: LauncherConfig, after: LauncherConfig): boolean =>
  before.launchMode !== after.launchMode ||
  before.dshPath !== after.dshPath ||
  before.command.join('\u0000') !== after.command.join('\u0000') ||
  before.cwd !== after.cwd ||
  before.shell !== after.shell ||
  before.stdio !== after.stdio ||
  before.host !== after.host ||
  before.port !== after.port ||
  before.ensureBuilt !== after.ensureBuilt ||
  before.ensureBuildCommand.join('\u0000') !== after.ensureBuildCommand.join('\u0000') ||
  envSignature(before.env) !== envSignature(after.env)

const applyConfigPatch = async (patch: Partial<LauncherConfig>): Promise<LauncherConfig> => {
  const previous = config
  const wasRunning = stateSummary().running
  const modeChanged = patch.launchMode !== undefined && patch.launchMode !== config.launchMode
  const merged = { ...config, ...patch }
  config = merged
  if (modeChanged) {
    // Let loadConfig re-derive command/cwd/shell for the new launch mode
    // instead of carrying over the previous mode's values.
    const { command: _command, cwd: _cwd, shell: _shell, ...clean } = merged
    persistConfig(clean)
  } else {
    persistConfig()
  }
  config = loadConfig(configDir) // re-validate and re-derive url/command
  // Write the canonical config back so derived fields (url/command) on disk
  // never stay stale after a port/host change.
  persistConfig()
  const restart = wasRunning && lifecycleConfigChanged(previous, config)
  // Keep the live lifecycle on the latest config so the next start uses the
  // new port/command even if the harness was running when this was saved.
  lifecycle?.updateConfig(config)
  broadcast('launcher:config', config)
  broadcast('launcher:state', stateSummary())
  if (restart) {
    // A running DSH must actually follow a port/command change: stop the old
    // child first, then start exactly one child on the new settings.
    await lifecycle?.stop()
    await lifecycle?.start()
  }
  refreshTray()
  return config
}

let configSaveQueue: Promise<unknown> = Promise.resolve()

const saveConfig = (patch: Partial<LauncherConfig>): Promise<LauncherConfig> => {
  // Serialize saves so two quick clicks cannot start two DSH children.
  const task = configSaveQueue.then(() => applyConfigPatch(patch))
  configSaveQueue = task.then(() => undefined, () => undefined)
  return task
}

/** Reset to the factory (unconfigured) state; stops any running harness first. */
async function resetConfig(): Promise<LauncherConfig> {
  await lifecycle?.stop()
  config = { ...DEFAULT_CONFIG }
  persistConfig()
  config = loadConfig(configDir)
  createLifecycle()
  broadcast('launcher:config', config)
  broadcast('launcher:state', stateSummary())
  refreshTray()
  return config
}

// ── Window / tray / close behavior ──────────────────────────────────────────

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 920,
    height: 680,
    show: false,
    autoHideMenuBar: true,
    icon: nativeImage.createFromDataURL(WINDOW_ICON_DATA_URL),
    title: 'DSH-Launcher',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // ESM preload scripts require the sandbox to be disabled.
      sandbox: false,
    },
  })

  win.on('ready-to-show', () => win.show())

  win.on('close', event => {
    if (!quitting) {
      event.preventDefault()
      void handleWindowClose(win)
    }
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

async function handleWindowClose(win: BrowserWindow): Promise<void> {
  // First close without an explicit choice → ask and remember.
  if (config.closeBehavior === undefined) {
    const lang = config.language
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: [translate(lang, 'settings.exit'), translate(lang, 'settings.tray')],
      defaultId: 1,
      cancelId: 1,
      title: translate(lang, 'dialog.closeTitle'),
      message: translate(lang, 'dialog.closeMessage'),
      detail: translate(lang, 'dialog.closeDetail'),
    })
    config.closeBehavior = response === 0 ? 'exit' : 'tray'
    persistConfig()
  }

  if (config.closeBehavior === 'exit') {
    void quitApp()
  } else {
    win.hide()
  }
}

function buildTrayMenu(): Menu {
  const running = stateSummary().running
  const lang = config.language
  return Menu.buildFromTemplate([
    { label: translate(lang, 'tray.open'), click: () => { mainWindow?.show(); mainWindow?.focus() } },
    { type: 'separator' },
    { label: translate(lang, 'home.start'), enabled: !running, click: () => void startHarness() },
    { label: translate(lang, 'home.stop'), enabled: running, click: () => void stopHarness() },
    { type: 'separator' },
    { label: translate(lang, 'tray.quit'), click: () => void quitApp() },
  ])
}

function refreshTray(): void {
  tray?.setContextMenu(buildTrayMenu())
}

function createTray(): void {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)
  tray = new Tray(icon)
  tray.setToolTip('DSH-Launcher')
  tray.setContextMenu(buildTrayMenu())
  tray.on('click', () => {
    mainWindow?.show()
    mainWindow?.focus()
  })
}

// ── Quit (stop harness first, then exit) ────────────────────────────────────

async function quitApp(): Promise<void> {
  if (quitting) return
  quitting = true
  if (config.onClose !== 'detach') {
    await lifecycle?.stop()
  }
  app.quit()
}

// ── IPC ─────────────────────────────────────────────────────────────────────

function registerIpc(): void {
  ipcMain.handle('launcher:get-state', () => stateSummary())
  ipcMain.handle('launcher:get-config', () => config)
  ipcMain.handle('launcher:get-versions', (): VersionInfo => ({
    launcher: app.getVersion(),
    dsh: readDshVersion(config),
  }))
  ipcMain.handle('launcher:save-config', (_event, patch: Partial<LauncherConfig>) => saveConfig(patch))
  ipcMain.handle('launcher:reset-config', () => resetConfig())
  ipcMain.handle('launcher:start', () => startHarness())
  ipcMain.handle('launcher:stop', () => stopHarness())
  ipcMain.handle('launcher:detect-env', (_event, dshPath?: unknown, locale?: unknown) =>
    detectEnv(typeof dshPath === 'string' ? dshPath : '', isLocale(locale) ? locale : config.language),
  )
  ipcMain.handle('launcher:pick-directory', async () => {
    const title = translate(config.language, 'dialog.pickDirTitle')
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory', 'createDirectory'] })
      : await dialog.showOpenDialog({ title, properties: ['openDirectory', 'createDirectory'] })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })
  ipcMain.handle('launcher:create-shortcut', () =>
    createShortcut(process.execPath, desktopShortcutPath(), config.language),
  )
  ipcMain.handle('launcher:open-url', async (_event, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url)
    }
  })
  ipcMain.handle('launcher:open-web', async () => {
    // DSH >= 0.3 requires the tokenized entry URL printed at startup; the bare
    // host:port answers 401. Fall back to the configured base URL when an
    // externally started instance gave us no startup line to read.
    const url = lifecycle?.entryUrl ?? config.url
    if (/^https?:\/\//i.test(url)) {
      await shell.openExternal(url)
    }
  })
}

// ── Bootstrap ───────────────────────────────────────────────────────────────

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })

  void app.whenReady().then(() => {
    configDir = app.getPath('userData')
    config = loadConfig(configDir)
    createLifecycle()
    registerIpc()
    mainWindow = createWindow()
    createTray()

    // Requirement: opening the app auto-starts when the config is complete.
    if (isConfigured(config) && config.autoStartOnLaunch) {
      void startHarness()
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createWindow()
      }
    })
  })
}

app.on('before-quit', event => {
  if (!quitting) {
    event.preventDefault()
    void quitApp()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
