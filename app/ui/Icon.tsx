import { Image } from "nsh";
import arrowDown from "./icons/arrow-down.svg";
import arrowUp from "./icons/arrow-up.svg";
import check from "./icons/check.svg";
import chevronDown from "./icons/chevron-down.svg";
import chevronLeft from "./icons/chevron-left.svg";
import chevronRight from "./icons/chevron-right.svg";
import chevronUp from "./icons/chevron-up.svg";
import circleAlert from "./icons/circle-alert.svg";
import circleCheck from "./icons/circle-check.svg";
import circleX from "./icons/circle-x.svg";
import clock from "./icons/clock.svg";
import contact from "./icons/contact.svg";
import copy from "./icons/copy.svg";
import download from "./icons/download.svg";
import ellipsis from "./icons/ellipsis.svg";
import externalLink from "./icons/external-link.svg";
import eye from "./icons/eye.svg";
import fileText from "./icons/file-text.svg";
import folderOpen from "./icons/folder-open.svg";
import forward from "./icons/forward.svg";
import globe from "./icons/globe.svg";
import image from "./icons/image.svg";
import inbox from "./icons/inbox.svg";
import info from "./icons/info.svg";
import kanban from "./icons/kanban.svg";
import keyRound from "./icons/key-round.svg";
import layoutDashboard from "./icons/layout-dashboard.svg";
import link from "./icons/link.svg";
import mail from "./icons/mail.svg";
import mapPin from "./icons/map-pin.svg";
import maximize from "./icons/maximize.svg";
import maximize2 from "./icons/maximize-2.svg";
import megaphone from "./icons/megaphone.svg";
import messageCircle from "./icons/message-circle.svg";
import messageSquare from "./icons/message-square.svg";
import minimize from "./icons/minimize.svg";
import moreHorizontal from "./icons/more-horizontal.svg";
import paperclip from "./icons/paperclip.svg";
import pencil from "./icons/pencil.svg";
import phone from "./icons/phone.svg";
import pin from "./icons/pin.svg";
import plus from "./icons/plus.svg";
import refreshCw from "./icons/refresh-cw.svg";
import reply from "./icons/reply.svg";
import rotateCcw from "./icons/rotate-ccw.svg";
import rotateCw from "./icons/rotate-cw.svg";
import search from "./icons/search.svg";
import send from "./icons/send.svg";
import settings from "./icons/settings.svg";
import shieldCheck from "./icons/shield-check.svg";
import smile from "./icons/smile.svg";
import smilePlus from "./icons/smile-plus.svg";
import sparkles from "./icons/sparkles.svg";
import tag from "./icons/tag.svg";
import trash2 from "./icons/trash-2.svg";
import triangleAlert from "./icons/triangle-alert.svg";
import unlink from "./icons/unlink.svg";
import upload from "./icons/upload.svg";
import userPlus from "./icons/user-plus.svg";
import users from "./icons/users.svg";
import x from "./icons/x.svg";
import zap from "./icons/zap.svg";
import zoomIn from "./icons/zoom-in.svg";
import zoomOut from "./icons/zoom-out.svg";
import bell from "./icons/bell.svg";
import bellOff from "./icons/bell-off.svg";
import video from "./icons/video.svg";
import play from "./icons/play.svg";
import pause from "./icons/pause.svg";
import volume2 from "./icons/volume-2.svg";
import volumeX from "./icons/volume-x.svg";
import phoneMissed from "./icons/phone-missed.svg";
import pinOff from "./icons/pin-off.svg";
import squareCheck from "./icons/square-check.svg";
import square from "./icons/square.svg";
import panelRight from "./icons/panel-right.svg";
import panelLeft from "./icons/panel-left.svg";
import channelZalo from "./icons/channel-zalo.svg";
import channelWhatsapp from "./icons/channel-whatsapp.svg";
import mailOpen from "./icons/mail-open.svg";
import listChecks from "./icons/list-checks.svg";
import listFilter from "./icons/list-filter.svg";
import checkCheck from "./icons/check-check.svg";

const ICONS = {
  "arrow-down": arrowDown,
  "arrow-up": arrowUp,
  "check": check,
  "chevron-down": chevronDown,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  "chevron-up": chevronUp,
  "circle-alert": circleAlert,
  "circle-check": circleCheck,
  "circle-x": circleX,
  "clock": clock,
  "contact": contact,
  "copy": copy,
  "download": download,
  "ellipsis": ellipsis,
  "external-link": externalLink,
  "eye": eye,
  "file-text": fileText,
  "folder-open": folderOpen,
  "forward": forward,
  "globe": globe,
  "image": image,
  "inbox": inbox,
  "info": info,
  "kanban": kanban,
  "key-round": keyRound,
  "layout-dashboard": layoutDashboard,
  "link": link,
  "mail": mail,
  "map-pin": mapPin,
  "maximize": maximize,
  "maximize-2": maximize2,
  "megaphone": megaphone,
  "message-circle": messageCircle,
  "message-square": messageSquare,
  "minimize": minimize,
  "more-horizontal": moreHorizontal,
  "paperclip": paperclip,
  "pencil": pencil,
  "phone": phone,
  "pin": pin,
  "plus": plus,
  "refresh-cw": refreshCw,
  "reply": reply,
  "rotate-ccw": rotateCcw,
  "rotate-cw": rotateCw,
  "search": search,
  "send": send,
  "settings": settings,
  "shield-check": shieldCheck,
  "smile": smile,
  "smile-plus": smilePlus,
  "sparkles": sparkles,
  "tag": tag,
  "trash-2": trash2,
  "triangle-alert": triangleAlert,
  "unlink": unlink,
  "upload": upload,
  "user-plus": userPlus,
  "users": users,
  "x": x,
  "zap": zap,
  "zoom-in": zoomIn,
  "zoom-out": zoomOut,
  "bell": bell,
  "bell-off": bellOff,
  "video": video,
  "play": play,
  "pause": pause,
  "volume-2": volume2,
  "volume-x": volumeX,
  "phone-missed": phoneMissed,
  "pin-off": pinOff,
  "square-check": squareCheck,
  "square": square,
  "panel-right": panelRight,
  "panel-left": panelLeft,
  "channel-zalo": channelZalo,
  "channel-whatsapp": channelWhatsapp,
  "mail-open": mailOpen,
  "list-checks": listChecks,
  "list-filter": listFilter,
  "check-check": checkCheck,
} as const;

export type IconName = keyof typeof ICONS;

/** A Lucide glyph (ISC licence), drawn bare at 16px by default and tinted from a token class (`tint-ink-secondary`). */
export function Icon(props: { name: IconName; size?: number; class?: string; testID?: string }) {
  return (
    <Image
      testID={props.testID}
      importantForAccessibility="no"
      src={ICONS[props.name]}
      style={{ width: props.size ?? 16, height: props.size ?? 16 }}
      class={props.class ?? "tint-ink-secondary"}
    />
  );
}
