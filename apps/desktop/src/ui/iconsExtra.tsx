import Activity01Icon from "@hugeicons/core-free-icons/Activity01Icon";
import Analytics01Icon from "@hugeicons/core-free-icons/Analytics01Icon";
import Archive03Icon from "@hugeicons/core-free-icons/Archive03Icon";
import ArrowExpand01Icon from "@hugeicons/core-free-icons/ArrowExpand01Icon";
import ArrowExpandDiagonal01Icon from "@hugeicons/core-free-icons/ArrowExpandDiagonal01Icon";
import ArrowShrink01Icon from "@hugeicons/core-free-icons/ArrowShrink01Icon";
import ArrowShrink02Icon from "@hugeicons/core-free-icons/ArrowShrink02Icon";
import ArrowTurnBackwardIcon from "@hugeicons/core-free-icons/ArrowTurnBackwardIcon";
import Book01Icon from "@hugeicons/core-free-icons/Book01Icon";
import BookOpen01Icon from "@hugeicons/core-free-icons/BookOpen01Icon";
import Brain02Icon from "@hugeicons/core-free-icons/Brain02Icon";
import Bug01Icon from "@hugeicons/core-free-icons/Bug01Icon";
import Calendar03Icon from "@hugeicons/core-free-icons/Calendar03Icon";
import Chemistry01Icon from "@hugeicons/core-free-icons/Chemistry01Icon";
import CommandLineIcon from "@hugeicons/core-free-icons/CommandLineIcon";
import ComputerTerminal01Icon from "@hugeicons/core-free-icons/ComputerTerminal01Icon";
import CursorRectangleSelection01Icon from "@hugeicons/core-free-icons/CursorRectangleSelection01Icon";
import DragDropVerticalIcon from "@hugeicons/core-free-icons/DragDropVerticalIcon";
import FileAddIcon from "@hugeicons/core-free-icons/FileAddIcon";
import FilterIcon from "@hugeicons/core-free-icons/FilterIcon";
import FireIcon from "@hugeicons/core-free-icons/FireIcon";
import GitCommitHorizontalIcon from "@hugeicons/core-free-icons/GitCommitHorizontalIcon";
import GitCompareIcon from "@hugeicons/core-free-icons/GitCompareIcon";
import GithubIcon from "@hugeicons/core-free-icons/GithubIcon";
import HardDriveIcon from "@hugeicons/core-free-icons/HardDriveIcon";
import HierarchyIcon from "@hugeicons/core-free-icons/HierarchyIcon";
import HierarchySquare02Icon from "@hugeicons/core-free-icons/HierarchySquare02Icon";
import HourglassIcon from "@hugeicons/core-free-icons/HourglassIcon";
import Image01Icon from "@hugeicons/core-free-icons/Image01Icon";
import ImageNotFound01Icon from "@hugeicons/core-free-icons/ImageNotFound01Icon";
import Key01Icon from "@hugeicons/core-free-icons/Key01Icon";
import LayoutThreeColumnIcon from "@hugeicons/core-free-icons/LayoutThreeColumnIcon";
import ListViewIcon from "@hugeicons/core-free-icons/ListViewIcon";
import Logout01Icon from "@hugeicons/core-free-icons/Logout01Icon";
import Message02Icon from "@hugeicons/core-free-icons/Message02Icon";
import MessageAdd01Icon from "@hugeicons/core-free-icons/MessageAdd01Icon";
import MessageMultiple01Icon from "@hugeicons/core-free-icons/MessageMultiple01Icon";
import Moon02Icon from "@hugeicons/core-free-icons/Moon02Icon";
import MoreHorizontalIcon from "@hugeicons/core-free-icons/MoreHorizontalIcon";
import MoveRightIcon from "@hugeicons/core-free-icons/MoveRightIcon";
import Notification01Icon from "@hugeicons/core-free-icons/Notification01Icon";
import PaintBoardIcon from "@hugeicons/core-free-icons/PaintBoardIcon";
import PaintBrush01Icon from "@hugeicons/core-free-icons/PaintBrush01Icon";
import PauseIcon from "@hugeicons/core-free-icons/PauseIcon";
import PlayIcon from "@hugeicons/core-free-icons/PlayIcon";
import Plug01Icon from "@hugeicons/core-free-icons/Plug01Icon";
import PuzzleIcon from "@hugeicons/core-free-icons/PuzzleIcon";
import RamMemoryIcon from "@hugeicons/core-free-icons/RamMemoryIcon";
import SentIcon from "@hugeicons/core-free-icons/SentIcon";
import SlidersHorizontalIcon from "@hugeicons/core-free-icons/SlidersHorizontalIcon";
import Stethoscope02Icon from "@hugeicons/core-free-icons/Stethoscope02Icon";
import StopCircleIcon from "@hugeicons/core-free-icons/StopCircleIcon";
import Sun03Icon from "@hugeicons/core-free-icons/Sun03Icon";
import Tablet01Icon from "@hugeicons/core-free-icons/Tablet01Icon";
import Tag01Icon from "@hugeicons/core-free-icons/Tag01Icon";
import TextWrapIcon from "@hugeicons/core-free-icons/TextWrapIcon";
import TickDouble02Icon from "@hugeicons/core-free-icons/TickDouble02Icon";
import ToolsIcon from "@hugeicons/core-free-icons/ToolsIcon";
import Unlink01Icon from "@hugeicons/core-free-icons/Unlink01Icon";
import UserMultipleIcon from "@hugeicons/core-free-icons/UserMultipleIcon";
import WebhookIcon from "@hugeicons/core-free-icons/WebhookIcon";
import { Custom, type IconProps, Ring, Rounded, UpArrowRing } from "./iconCore";

export const Activity = (props: IconProps) => <Rounded name="Activity" icon={Activity01Icon} {...props} />;
export const Archive = (props: IconProps) => <Rounded name="Archive" icon={Archive03Icon} {...props} />;
export const ArrowDown = (props: IconProps) => (
  <Custom name="ArrowDown" {...props}>
    <path d="M12 3v18m-7-7 7 7 7-7" />
  </Custom>
);
export const ArrowLeft = (props: IconProps) => (
  <Custom name="ArrowLeft" {...props}>
    <path d="M21 12H3m7-7-7 7 7 7" />
  </Custom>
);
export const ArrowRight = (props: IconProps) => (
  <Custom name="ArrowRight" {...props}>
    <path d="M3 12h18m-7-7 7 7-7 7" />
  </Custom>
);
export const BarChart3 = (props: IconProps) => <Rounded name="BarChart3" icon={Analytics01Icon} {...props} />;
export const Bell = (props: IconProps) => <Rounded name="Bell" icon={Notification01Icon} {...props} />;
export const Blocks = (props: IconProps) => <Rounded name="Blocks" icon={PuzzleIcon} {...props} />;
export const Book = (props: IconProps) => <Rounded name="Book" icon={Book01Icon} {...props} />;
export const BookOpen = (props: IconProps) => <Rounded name="BookOpen" icon={BookOpen01Icon} {...props} />;
export const Brain = (props: IconProps) => <Rounded name="Brain" icon={Brain02Icon} {...props} />;
export const Bug = (props: IconProps) => <Rounded name="Bug" icon={Bug01Icon} {...props} />;
export const CalendarDays = (props: IconProps) => (
  <Rounded name="CalendarDays" icon={Calendar03Icon} {...props} />
);
export { ChartColumn, Download } from "./icons";
export const CheckCheck = (props: IconProps) => (
  <Rounded name="CheckCheck" icon={TickDouble02Icon} {...props} />
);
export const CircleArrowUp = (props: IconProps) => <UpArrowRing name="CircleArrowUp" {...props} />;
export const CirclePlus = (props: IconProps) => (
  <Ring name="CirclePlus" {...props}>
    <path d="M8 12h8m-4-4v8" />
  </Ring>
);
export const CircleSlash = (props: IconProps) => (
  <Ring name="CircleSlash" {...props}>
    <path d="M5.2 5.2l13.6 13.6" />
  </Ring>
);
export const Columns3 = (props: IconProps) => (
  <Rounded name="Columns3" icon={LayoutThreeColumnIcon} {...props} />
);
export const Cpu = (props: IconProps) => (
  <Custom name="Cpu" {...props}>
    <rect x="5" y="5" width="14" height="14" rx="4" />
    <path d="M9 3v2m6-2v2M9 19v2m6-2v2M3 9h2m-2 6h2m14-6h2m-2 6h2" />
  </Custom>
);
export const HardDrive = (props: IconProps) => <Rounded name="HardDrive" icon={HardDriveIcon} {...props} />;
export const MemoryStick = (props: IconProps) => (
  <Rounded name="MemoryStick" icon={RamMemoryIcon} {...props} />
);
export const CornerDownLeft = (props: IconProps) => (
  <Rounded name="CornerDownLeft" icon={ArrowTurnBackwardIcon} {...props} />
);
export const FilePlus = (props: IconProps) => <Rounded name="FilePlus" icon={FileAddIcon} {...props} />;
export const FilePlus2 = (props: IconProps) => <Rounded name="FilePlus2" icon={FileAddIcon} {...props} />;
export const Filter = (props: IconProps) => <Rounded name="Filter" icon={FilterIcon} {...props} />;
export const Flame = (props: IconProps) => <Rounded name="Flame" icon={FireIcon} {...props} />;
export const FlaskConical = (props: IconProps) => (
  <Rounded name="FlaskConical" icon={Chemistry01Icon} {...props} />
);
export const GitCommitHorizontal = (props: IconProps) => (
  <Rounded name="GitCommitHorizontal" icon={GitCommitHorizontalIcon} {...props} />
);
export const GitCompareArrows = (props: IconProps) => (
  <Rounded name="GitCompareArrows" icon={GitCompareIcon} {...props} />
);
export const Github = (props: IconProps) => <Rounded name="Github" icon={GithubIcon} {...props} />;
export const LogOut = (props: IconProps) => <Rounded name="LogOut" icon={Logout01Icon} {...props} />;
export const GripVertical = (props: IconProps) => (
  <Rounded name="GripVertical" icon={DragDropVerticalIcon} {...props} />
);
export const Hammer = (props: IconProps) => <Rounded name="Hammer" icon={ToolsIcon} {...props} />;
export const History = (props: IconProps) => (
  <Custom name="History" {...props}>
    <path d="M3 9a9 9 0 1 1 0 6M3 4v5h5M12 7.5V12l3 2" />
  </Custom>
);
export const Hourglass = (props: IconProps) => <Rounded name="Hourglass" icon={HourglassIcon} {...props} />;
export const Image = (props: IconProps) => <Rounded name="Image" icon={Image01Icon} {...props} />;
export const ImageOff = (props: IconProps) => (
  <Rounded name="ImageOff" icon={ImageNotFound01Icon} {...props} />
);
export const KeyRound = (props: IconProps) => <Rounded name="KeyRound" icon={Key01Icon} {...props} />;
export const Keyboard = (props: IconProps) => (
  <Custom name="Keyboard" {...props}>
    <rect x="2" y="5" width="20" height="14" rx="4" />
    <path d="M7 10h.5m4.25 0h.5M16.5 10h.5M8 14h8" />
  </Custom>
);
export const List = (props: IconProps) => <Rounded name="List" icon={ListViewIcon} {...props} />;
export const ListTree = (props: IconProps) => (
  <Rounded name="ListTree" icon={HierarchySquare02Icon} {...props} />
);
export const Maximize2 = (props: IconProps) => (
  <Rounded name="Maximize2" icon={ArrowExpand01Icon} {...props} />
);
export const MessageSquarePlus = (props: IconProps) => (
  <Rounded name="MessageSquarePlus" icon={MessageAdd01Icon} {...props} />
);
export const MessageSquareText = (props: IconProps) => (
  <Rounded name="MessageSquareText" icon={Message02Icon} {...props} />
);
export const MessagesSquare = (props: IconProps) => (
  <Rounded name="MessagesSquare" icon={MessageMultiple01Icon} {...props} />
);
export const Minimize2 = (props: IconProps) => (
  <Rounded name="Minimize2" icon={ArrowShrink01Icon} {...props} />
);
export const Moon = (props: IconProps) => <Rounded name="Moon" icon={Moon02Icon} {...props} />;
export const MoreHorizontal = (props: IconProps) => (
  <Rounded name="MoreHorizontal" icon={MoreHorizontalIcon} {...props} />
);
export const MoveRight = (props: IconProps) => <Rounded name="MoveRight" icon={MoveRightIcon} {...props} />;
export const Network = (props: IconProps) => <Rounded name="Network" icon={HierarchyIcon} {...props} />;
export const Palette = (props: IconProps) => <Rounded name="Palette" icon={PaintBoardIcon} {...props} />;
export const Paintbrush = (props: IconProps) => (
  <Rounded name="Paintbrush" icon={PaintBrush01Icon} {...props} />
);
export const Pause = (props: IconProps) => <Rounded name="Pause" icon={PauseIcon} {...props} />;
export const Play = (props: IconProps) => <Rounded name="Play" icon={PlayIcon} {...props} />;
export const Plug = (props: IconProps) => <Rounded name="Plug" icon={Plug01Icon} {...props} />;
export const RotateCcw = (props: IconProps) => (
  <Custom name="RotateCcw" {...props}>
    <path d="M3 9a9 9 0 1 1 0 6M3 4v5h5" />
  </Custom>
);
export const Send = (props: IconProps) => <Rounded name="Send" icon={SentIcon} {...props} />;
export const SlidersHorizontal = (props: IconProps) => (
  <Rounded name="SlidersHorizontal" icon={SlidersHorizontalIcon} {...props} />
);
export const Expand = (props: IconProps) => (
  <Rounded name="Expand" icon={ArrowExpandDiagonal01Icon} {...props} />
);
export const Shrink = (props: IconProps) => <Rounded name="Shrink" icon={ArrowShrink02Icon} {...props} />;
export const SquareMousePointer = (props: IconProps) => (
  <Rounded name="SquareMousePointer" icon={CursorRectangleSelection01Icon} {...props} />
);
export const Tablet = (props: IconProps) => <Rounded name="Tablet" icon={Tablet01Icon} {...props} />;
export const SquareStop = (props: IconProps) => (
  <Rounded name="SquareStop" icon={StopCircleIcon} {...props} />
);
export const Stethoscope = (props: IconProps) => (
  <Rounded name="Stethoscope" icon={Stethoscope02Icon} {...props} />
);
export const Sun = (props: IconProps) => <Rounded name="Sun" icon={Sun03Icon} {...props} />;
export const Tag = (props: IconProps) => <Rounded name="Tag" icon={Tag01Icon} {...props} />;
export const Terminal = (props: IconProps) => <Rounded name="Terminal" icon={CommandLineIcon} {...props} />;
export const TerminalSquare = (props: IconProps) => (
  <Rounded name="TerminalSquare" icon={ComputerTerminal01Icon} {...props} />
);
export const Undo2 = (props: IconProps) => (
  <Custom name="Undo2" {...props}>
    <path d="M8 4 3 9l5 5M3 9h11a6 6 0 0 1 0 12h-2" />
  </Custom>
);
export const Unplug = (props: IconProps) => <Rounded name="Unplug" icon={Unlink01Icon} {...props} />;
export const Users = (props: IconProps) => <Rounded name="Users" icon={UserMultipleIcon} {...props} />;
export const Webhook = (props: IconProps) => <Rounded name="Webhook" icon={WebhookIcon} {...props} />;
export const TextWrap = (props: IconProps) => <Rounded name="TextWrap" icon={TextWrapIcon} {...props} />;
